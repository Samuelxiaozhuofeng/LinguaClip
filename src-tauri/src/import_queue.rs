// Imports run one at a time, in the order they were started (two whisper runs at
// once would each take every core), and a deleted card stops its import.
use std::cell::RefCell;
use std::process::Child;
use std::sync::{Arc, Condvar, Mutex, MutexGuard, PoisonError};
use std::time::{Duration, Instant};

pub(crate) const CANCELLED: &str = "cancelled";
const EARLY_CANCEL_TTL: Duration = Duration::from_secs(5);
const MAX_EARLY_CANCELS: usize = 64;

struct Line {
  // Waiting or running, in order; the first one runs.
  ids: Vec<String>,
  // Non-blocking ("light") imports currently registered.
  light_ids: Vec<String>,
  cancelled: Vec<String>,
  // Cancel requests that arrived before the job registered (pruned after EARLY_CANCEL_TTL).
  early_cancelled: Vec<(String, Instant)>,
  // Jobs that just ended: a cancel for one of these is late, not early (same TTL).
  finished: Vec<(String, Instant)>,
  // Permanently deleted jobs: never allowed to re-enter the queue until cleared.
  tombstones: Vec<String>,
  // The running import's current tool (yt-dlp / ffmpeg / whisper-cli).
  child: Option<(String, Arc<Mutex<Child>>)>,
}

static LINE: Mutex<Line> = Mutex::new(Line {
  ids: Vec::new(),
  light_ids: Vec::new(),
  cancelled: Vec::new(),
  early_cancelled: Vec::new(),
  finished: Vec::new(),
  tombstones: Vec::new(),
  child: None,
});
static TURN: Condvar = Condvar::new();

thread_local! {
  // The import this thread is running, so run_streaming can register its child.
  static CURRENT: RefCell<Option<String>> = const { RefCell::new(None) };
}

fn line() -> MutexGuard<'static, Line> {
  LINE.lock().unwrap_or_else(PoisonError::into_inner)
}

// Both short-lived id lists (early cancels, just-finished jobs) expire after EARLY_CANCEL_TTL.
fn prune_early(list: &mut Vec<(String, Instant)>, now: Instant) {
  list.retain(|(_, ts)| now.saturating_duration_since(*ts) < EARLY_CANCEL_TTL);
}

fn remember(list: &mut Vec<(String, Instant)>, id: &str, now: Instant) {
  if let Some((_, ts)) = list.iter_mut().find(|(x, _)| x == id) {
    *ts = now;
    return;
  }
  if list.len() >= MAX_EARLY_CANCELS {
    list.remove(0);
  }
  list.push((id.to_string(), now));
}

fn release_slot(id: &str, light: bool) {
  let mut line = line();
  let slots = if light { &mut line.light_ids } else { &mut line.ids };
  if let Some(i) = slots.iter().position(|x| x == id) {
    slots.remove(i);
  }
  if !line.ids.iter().any(|x| x == id) && !line.light_ids.iter().any(|x| x == id) {
    line.cancelled.retain(|x| x != id);
    let now = Instant::now();
    prune_early(&mut line.finished, now);
    remember(&mut line.finished, id, now);
  }
  if line.child.as_ref().is_some_and(|(owner, _)| owner == id) {
    line.child = None;
  }
  drop(line);
  CURRENT.with(|c| {
    let mut cur = c.borrow_mut();
    if cur.as_deref() == Some(id) {
      *cur = None;
    }
  });
  if !light {
    TURN.notify_all();
  }
}

// A slot reserved before the worker thread starts, so an immediate cancel finds it.
pub(crate) struct Ticket {
  id: String,
  light: bool,
  active: bool,
}

impl Drop for Ticket {
  fn drop(&mut self) {
    if self.active {
      release_slot(&self.id, self.light);
    }
  }
}

impl Ticket {
  pub(crate) fn wait_turn(mut self, on_wait: impl FnOnce()) -> Result<Turn, String> {
    self.active = false;
    let turn = Turn { id: std::mem::take(&mut self.id), light: self.light };
    let mut line = line();
    if line.cancelled.iter().any(|x| x == &turn.id) || line.tombstones.iter().any(|x| x == &turn.id) {
      drop(line);
      drop(turn);
      return Err(CANCELLED.into());
    }
    if !turn.light {
      if line.ids.first().is_some_and(|first| first != &turn.id) {
        drop(line); // the event goes out without holding up cancel / check
        on_wait();
        line = self::line();
      }
      loop {
        if line.cancelled.iter().any(|x| x == &turn.id) || line.tombstones.iter().any(|x| x == &turn.id) {
          drop(line); // Turn's drop takes the lock
          drop(turn);
          return Err(CANCELLED.into());
        }
        if line.ids.first().is_some_and(|first| first == &turn.id) {
          break;
        }
        line = TURN.wait(line).unwrap_or_else(PoisonError::into_inner);
      }
    }
    drop(line);
    CURRENT.with(|c| *c.borrow_mut() = Some(turn.id.clone()));
    Ok(turn)
  }
}

// Holding it = this import's place in the line; dropping it lets the next one go.
pub(crate) struct Turn {
  id: String,
  light: bool,
}

impl Drop for Turn {
  fn drop(&mut self) {
    release_slot(&self.id, self.light);
  }
}

// Reserves a slot before spawning the worker thread (light jobs skip the serial wait
// but remain cancellable). Consumes any matching early-cancel mark.
pub(crate) fn reserve(id: &str, light: bool) -> Result<Ticket, String> {
  let mut line = line();
  let now = Instant::now();
  prune_early(&mut line.early_cancelled, now);
  line.finished.retain(|(x, _)| x != id);
  if line.tombstones.iter().any(|x| x == id) {
    return Err(CANCELLED.into());
  }
  if let Some(i) = line.early_cancelled.iter().position(|(x, _)| x == id) {
    line.early_cancelled.remove(i);
    return Err(CANCELLED.into());
  }
  if light {
    line.light_ids.push(id.to_string());
  } else {
    line.ids.push(id.to_string());
  }
  Ok(Ticket { id: id.to_string(), light, active: true })
}

// Joins the line and blocks until it is this import's turn. `on_wait` runs once
// when someone is ahead (the card shows "queued").
pub(crate) fn wait_turn(id: &str, on_wait: impl FnOnce()) -> Result<Turn, String> {
  reserve(id, false)?.wait_turn(on_wait)
}

// Between steps: stop here if the card was deleted meanwhile.
pub(crate) fn check() -> Result<(), String> {
  if CURRENT.with(|c| {
    c.borrow().as_ref().is_some_and(|id| {
      let l = line();
      l.cancelled.contains(id) || l.tombstones.contains(id)
    })
  }) {
    return Err(CANCELLED.into());
  }
  Ok(())
}

// run_streaming's child, killable by cancel() while the running import owns it.
// Cancelled already: killed at once. Not on an import thread: nothing happens.
pub(crate) fn watch(child: &Arc<Mutex<Child>>) {
  let Some(id) = CURRENT.with(|c| c.borrow().clone()) else { return };
  let mut line = line();
  let cancelled = line.cancelled.contains(&id) || line.tombstones.contains(&id);
  line.child = Some((id, child.clone()));
  drop(line);
  if cancelled {
    kill(child);
  }
}

// The tool and anything it started (run_streaming gives it its own process group).
pub(crate) fn kill(child: &Arc<Mutex<Child>>) {
  let mut child = child.lock().unwrap_or_else(PoisonError::into_inner);
  #[cfg(all(unix, not(target_os = "android")))]
  {
    let _ = std::process::Command::new("/bin/kill").args(["-KILL", "--", &format!("-{}", child.id())]).status();
  }
  let _ = child.kill();
}

pub(crate) fn unwatch() {
  let Some(id) = CURRENT.with(|c| c.borrow().clone()) else { return };
  let mut line = line();
  if line.child.as_ref().is_some_and(|(owner, _)| *owner == id) {
    line.child = None;
  }
}

// The card is gone: a waiting import leaves the line, a running one loses its
// current tool and stops at the next check. An unknown id gets a short-lived
// early-cancel mark in case cancel arrived before the job registered; one that
// just ended gets nothing, so a same-id retry right after isn't killed.
pub(crate) fn cancel(id: &str) {
  let mut line = line();
  let now = Instant::now();
  prune_early(&mut line.early_cancelled, now);
  prune_early(&mut line.finished, now);
  let active = line.ids.iter().any(|x| x == id) || line.light_ids.iter().any(|x| x == id);
  if !active {
    let late = line.finished.iter().any(|(x, _)| x == id);
    if !late && !line.tombstones.iter().any(|x| x == id) {
      remember(&mut line.early_cancelled, id, now);
    }
    return;
  }
  if !line.cancelled.iter().any(|x| x == id) {
    line.cancelled.push(id.to_string());
  }
  let running = line.child.as_ref().filter(|(owner, _)| owner == id).map(|(_, child)| child.clone());
  drop(line); // never wait on the child's lock while holding the line's
  TURN.notify_all();
  if let Some(child) = running {
    kill(&child);
  }
}

// Permanently cancels a deleted record's job and blocks any late piece/finalize call from resuming it.
pub(crate) fn tombstone(id: &str) {
  {
    let mut l = line();
    if !l.tombstones.iter().any(|x| x == id) {
      l.tombstones.push(id.to_string());
    }
  }
  cancel(id);
}

#[allow(dead_code)]
pub(crate) fn clear_tombstone(id: &str) {
  let mut l = line();
  l.tombstones.retain(|x| x != id);
  l.early_cancelled.retain(|(x, _)| x != id);
}

#[allow(dead_code)]
pub(crate) fn is_tombstoned(id: &str) -> bool {
  line().tombstones.iter().any(|x| x == id)
}

#[cfg(test)]
mod tests {
  use super::*;
  use std::sync::mpsc;
  use std::thread;
  use std::time::Duration;

  #[test]
  fn one_at_a_time_in_order_and_cancel_while_waiting() {
    let first = wait_turn("q-a", || panic!("nobody ahead")).unwrap();
    let (tx, rx) = mpsc::channel();
    let waiting = |id: &'static str, tx: mpsc::Sender<String>| {
      thread::spawn(move || {
        let r = wait_turn(id, || tx.send(format!("{id} queued")).unwrap());
        tx.send(format!("{id} {}", if r.is_ok() { "runs" } else { "cancelled" })).unwrap();
      })
    };
    let b = waiting("q-b", tx.clone());
    assert_eq!(rx.recv().unwrap(), "q-b queued");
    let c = waiting("q-c", tx.clone());
    assert_eq!(rx.recv().unwrap(), "q-c queued");
    cancel("q-b");
    assert_eq!(rx.recv().unwrap(), "q-b cancelled");
    assert!(rx.recv_timeout(Duration::from_millis(100)).is_err(), "c must wait for a");
    drop(first);
    assert_eq!(rx.recv().unwrap(), "q-c runs");
    b.join().unwrap();
    c.join().unwrap();
    cancel("q-gone"); // finished or never started: nothing to do
    {
      let line = line();
      assert!(line.ids.is_empty() && line.cancelled.is_empty());
    }
    // One test: the line is shared, a second test running alongside would be "ahead".
    #[cfg(unix)]
    cancel_kills_the_running_tool();
    #[cfg(unix)]
    cancel_stops_run_streaming();
    crate::cloud_pieces::tests::cancel_drops_pieces_in_flight();
    tombstone_blocks_wait_turn_and_clears();
    cancel_before_wait_turn_is_not_ignored();
    reserved_job_cancelled_before_worker_waits();
    light_import_can_be_cancelled_without_blocking_queue();
    early_cancel_expires_after_ttl();
    late_cancel_after_finish_does_not_kill_retry();
    delete_before_quick_retry_registers_stops_it();
  }

  // A failed import, the user retries (same id) and deletes the card at once; the delete's
  // cancel_import can reach the queue before the retry's reserve. The retry must not run.
  fn delete_before_quick_retry_registers_stops_it() {
    let id = "quick-retry";
    drop(reserve(id, false).unwrap().wait_turn(|| panic!("nobody ahead")).unwrap()); // first attempt failed
    crate::import::cancel_import(id.to_string()); // card deleted
    let retry = reserve(id, false).map(|t| t.wait_turn(|| panic!("nobody ahead")));
    assert!(matches!(retry, Err(ref e) if e == CANCELLED), "a deleted card's retry must not run");
    clear_tombstone(id);
    let l = line();
    assert!(l.ids.is_empty() && l.cancelled.is_empty());
  }

  fn late_cancel_after_finish_does_not_kill_retry() {
    for light in [false, true] {
      let id = if light { "late-light" } else { "late-heavy" };
      let turn = reserve(id, light).unwrap().wait_turn(|| panic!("nobody ahead")).unwrap();
      drop(turn); // the import finished
      cancel(id); // a cancel that arrives after the end
      let retry = reserve(id, light).map(|t| t.wait_turn(|| panic!("nobody ahead")));
      assert!(matches!(retry, Ok(Ok(_))), "same-id retry after a late cancel must run ({id})");
    }
    let l = line();
    assert!(l.ids.is_empty() && l.light_ids.is_empty() && l.cancelled.is_empty());
  }

  fn cancel_before_wait_turn_is_not_ignored() {
    let id = "early-cancel-a";
    cancel(id);
    let err = wait_turn(id, || panic!("early-cancelled job must not queue"))
      .err()
      .expect("early cancel must cancel subsequent wait_turn");
    assert_eq!(err, CANCELLED);
    // Consumed once: a later retry with the same id is allowed to proceed.
    let turn = wait_turn(id, || panic!("nobody ahead")).unwrap();
    drop(turn);
  }

  fn reserved_job_cancelled_before_worker_waits() {
    let ticket = reserve("res-a", false).unwrap();
    cancel("res-a");
    let err = ticket
      .wait_turn(|| panic!("already-cancelled ticket must not emit queued"))
      .err()
      .expect("cancel after reserve must stop worker before running");
    assert_eq!(err, CANCELLED);
    let l = line();
    assert!(l.ids.is_empty() && l.cancelled.is_empty());
  }

  fn light_import_can_be_cancelled_without_blocking_queue() {
    // A light import starts immediately even while a heavy import holds the queue.
    let heavy = wait_turn("heavy-a", || panic!("nobody ahead")).unwrap();
    let light_ticket = reserve("light-a", true).unwrap();
    let (ready_tx, ready_rx) = mpsc::channel();
    let worker = thread::spawn(move || {
      let _turn = light_ticket.wait_turn(|| panic!("light import must not wait")).unwrap();
      let before = check();
      ready_tx.send(()).unwrap(); // only cancel once the worker is running and has checked
      while check().is_ok() {
        thread::sleep(Duration::from_millis(5));
      }
      (before, check())
    });
    ready_rx.recv().unwrap();
    cancel("light-a");
    let (before, after) = worker.join().unwrap();
    assert_eq!(before, Ok(()));
    assert_eq!(after, Err(CANCELLED.to_string()));
    // Cancelling a light import between reserve and wait_turn stops it before running.
    let light_b = reserve("light-b", true).unwrap();
    cancel("light-b");
    assert_eq!(light_b.wait_turn(|| panic!("light must not wait")).err().as_deref(), Some(CANCELLED));
    drop(heavy);
    let l = line();
    assert!(l.ids.is_empty() && l.light_ids.is_empty() && l.cancelled.is_empty());
  }

  fn early_cancel_expires_after_ttl() {
    let now = Instant::now();
    let mut early = Vec::new();
    remember(&mut early, "expired-a", now);
    prune_early(&mut early, now + EARLY_CANCEL_TTL);
    assert!(early.is_empty(), "early cancel must expire after TTL");
  }

  fn tombstone_blocks_wait_turn_and_clears() {
    let id = "tomb-a";
    assert!(!is_tombstoned(id));
    tombstone(id);
    assert!(is_tombstoned(id));
    let err = wait_turn(id, || panic!("tombstoned job must not queue")).err().unwrap();
    assert_eq!(err, CANCELLED);
    clear_tombstone(id);
    assert!(!is_tombstoned(id));
    let turn = wait_turn(id, || panic!("nobody ahead")).unwrap();
    tombstone(id);
    assert_eq!(check(), Err(CANCELLED.to_string()));
    drop(turn);
    clear_tombstone(id);
    assert!(!is_tombstoned(id));
  }

  // The real path: an import thread's tool, read line by line, stops within moments.
  #[cfg(unix)]
  fn cancel_stops_run_streaming() {
    let started = std::time::Instant::now();
    let worker = thread::spawn(|| {
      let _turn = wait_turn("s-a", || {}).unwrap();
      let mut cmd = std::process::Command::new("sh");
      // A helper (`sleep`) that holds our pipes, like a single-file yt-dlp's child.
      cmd.args(["-c", "echo hi; sleep 30.4321; echo late"]);
      let (code, _) = crate::import::run_streaming(cmd, |_| {}).unwrap();
      (code, check())
    });
    thread::sleep(Duration::from_millis(300));
    cancel("s-a");
    let (code, after) = worker.join().unwrap();
    assert_ne!(code, 0);
    assert_eq!(after, Err(CANCELLED.to_string()));
    assert!(started.elapsed() < Duration::from_secs(5));
    // The helper went too: nothing of ours is left sleeping.
    thread::sleep(Duration::from_millis(100));
    let left = std::process::Command::new("pgrep").args(["-f", "sleep 30.4321"]).output().unwrap();
    assert!(left.stdout.is_empty(), "helper still running");
  }

  #[cfg(unix)]
  fn cancel_kills_the_running_tool() {
    let turn = wait_turn("k-a", || {}).unwrap();
    let child = Arc::new(Mutex::new(std::process::Command::new("sleep").arg("30").spawn().unwrap()));
    watch(&child);
    cancel("k-a");
    let status = child.lock().unwrap().wait().unwrap();
    assert!(!status.success());
    assert_eq!(check(), Err(CANCELLED.to_string()));
    unwatch();
    drop(turn);
    assert_eq!(check(), Ok(()));
  }
}

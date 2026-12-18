// Runs ffmpeg for kept original sound (docs/keep-audio.md §4) without ever blocking on a full pipe: stdout and
// stderr are drained on their own threads while the child runs (each keeps only its last bytes), the child is
// killed when it outlives `limit` or when `cancel` is set, and the caller gets the exit status plus those tails.
// ffmpeg's description of an input (the `Duration:` and `Stream #` lines) is picked out of stderr line by line while
// it streams, so a flood of tracks / metadata can't push it out of the kept tail (`desc`).
// Also reads ffmpeg's `-progress` output for how much sound a decode really produced.
use std::io::Read;
use std::process::{Command, ExitStatus, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::thread::JoinHandle;
use std::time::{Duration, Instant};

pub(crate) struct Ran {
  pub status: ExitStatus,
  pub out: String,
  pub err: String,
  pub desc: String, // stderr's `Duration:` / `Stream #` lines, wherever they were (trimmed, in order)
}

const ERR_TAIL: usize = 8 * 1024;
const OUT_TAIL: usize = 64 * 1024;
const DESC_PREFIXES: [&str; 2] = ["Duration:", "Stream #"];
const DESC_LINES: usize = 4096; // at most this many picked lines
const LINE_MAX: usize = 4096; // longer lines are cut (a picked line is never that long; giant metadata lines are)

#[derive(Default)]
struct Drained {
  tail: Vec<u8>,
  desc: String,
}

// Picks the line if it is part of ffmpeg's description.
fn pick(line: &[u8], desc: &mut String, picked: &mut usize) {
  let s = String::from_utf8_lossy(line);
  let t = s.trim();
  if *picked < DESC_LINES && DESC_PREFIXES.iter().any(|p| t.starts_with(p)) {
    desc.push_str(t);
    desc.push('\n');
    *picked += 1;
  }
}

// Reads everything, keeps the last `max` bytes; with `describe` also picks the description lines as they stream by.
fn drain(mut r: impl Read + Send + 'static, max: usize, describe: bool) -> JoinHandle<Drained> {
  std::thread::spawn(move || {
    let mut d = Drained::default();
    let mut line: Vec<u8> = Vec::new();
    let mut picked = 0usize;
    let mut buf = [0u8; 8192];
    loop {
      match r.read(&mut buf) {
        Ok(0) | Err(_) => break,
        Ok(n) => {
          d.tail.extend_from_slice(&buf[..n]);
          if d.tail.len() > max * 2 {
            let cut = d.tail.len() - max;
            d.tail.drain(..cut);
          }
          if describe {
            for &b in &buf[..n] {
              if b == b'\n' || b == b'\r' {
                pick(&line, &mut d.desc, &mut picked);
                line.clear();
              } else if line.len() < LINE_MAX {
                line.push(b);
              }
            }
          }
        }
      }
    }
    if describe {
      pick(&line, &mut d.desc, &mut picked);
    }
    if d.tail.len() > max {
      let cut = d.tail.len() - max;
      d.tail.drain(..cut);
    }
    d
  })
}

fn text(h: JoinHandle<Drained>) -> (String, String) {
  let d = h.join().unwrap_or_default();
  (String::from_utf8_lossy(&d.tail).into_owned(), d.desc)
}

pub(crate) fn run(mut cmd: Command, limit: Duration, cancel: Option<&AtomicBool>) -> Result<Ran, String> {
  let mut child = cmd.stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::piped()).spawn().map_err(|e| format!("ffmpeg:{e}"))?;
  let out = drain(child.stdout.take().ok_or("ffmpeg:stdout")?, OUT_TAIL, false);
  let err = drain(child.stderr.take().ok_or("ffmpeg:stderr")?, ERR_TAIL, true);
  let start = Instant::now();
  let stop = |child: &mut std::process::Child| {
    let _ = child.kill();
    let _ = child.wait();
  };
  let status = loop {
    if cancel.is_some_and(|c| c.load(Ordering::SeqCst)) {
      stop(&mut child);
      let _ = (text(out), text(err));
      return Err("cancelled".into());
    }
    if start.elapsed() > limit {
      stop(&mut child);
      let _ = (text(out), text(err));
      return Err(format!("ffmpeg:timeout {}s", limit.as_secs()));
    }
    match child.try_wait() {
      Ok(Some(s)) => break s,
      Ok(None) => std::thread::sleep(Duration::from_millis(50)),
      Err(e) => {
        stop(&mut child);
        return Err(format!("ffmpeg:{e}"));
      }
    }
  };
  let (out, _) = text(out);
  let (err, desc) = text(err);
  Ok(Ran { status, out, err, desc })
}

// The last `out_time_us=` (microseconds) of `-progress pipe:1` output, in seconds: how far a decode really got.
pub(crate) fn progress_secs(out: &str) -> Option<f64> {
  out
    .lines()
    .rev()
    .find_map(|l| l.trim().strip_prefix("out_time_us=").and_then(|v| v.trim().parse::<i64>().ok()))
    .filter(|us| *us >= 0)
    .map(|us| us as f64 / 1_000_000.0)
}

#[cfg(test)]
#[path = "keep_audio_proc_tests.rs"]
mod tests;

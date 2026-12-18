// keep_audio_proc.rs: a child that floods stderr still finishes (drained while it runs, only the tail kept);
// one that runs too long or is cancelled is killed; -progress output parsing.
use super::*;

#[cfg(unix)]
#[test]
fn a_flood_on_stderr_never_blocks_and_only_the_tail_is_kept() {
  // 4 MB on stderr: far over any pipe buffer. Before the drain threads this hung forever.
  let mut cmd = Command::new("sh");
  cmd.args(["-c", "head -c 4000000 /dev/zero | tr '\\0' x >&2; echo last line >&2; echo done"]);
  let ran = run(cmd, Duration::from_secs(30), None).unwrap();
  assert!(ran.status.success());
  assert!(ran.err.len() <= ERR_TAIL);
  assert!(ran.err.trim_end().ends_with("last line"));
  assert_eq!(ran.out.trim(), "done");
}

// The description lines survive a flood of metadata between them: picked while stderr streams, not cut from the tail.
#[cfg(unix)]
#[test]
fn description_lines_survive_a_metadata_flood() {
  let script = "echo '  Duration: 00:01:00.50, start: 0.000000, bitrate: 1 kb/s' >&2; \
    echo '  Stream #0:0(eng): Audio: aac (LC), 48000 Hz, stereo, fltp (default)' >&2; \
    head -c 3000000 /dev/zero | tr '\\0' x | fold -w 200 | sed 's/^/      title : /' >&2; echo >&2; \
    echo '  Stream #0:1(jpn): Audio: opus, 48000 Hz, 5.1, fltp' >&2; \
    echo 'At least one output file must be specified' >&2; exit 1";
  let mut cmd = Command::new("sh");
  cmd.args(["-c", script]);
  let ran = run(cmd, Duration::from_secs(30), None).unwrap();
  assert!(!ran.err.contains("Duration:"), "the tail alone has lost it");
  let (dur, start, tracks) = crate::keep_audio::parse_tracks(&ran.desc);
  assert_eq!(dur, Some(60.5));
  assert_eq!(start, Some(0.0));
  assert_eq!(tracks.len(), 2);
  assert!(format!("{:?}", tracks[1]).contains("ch: Some(6)"));
}

#[cfg(unix)]
#[test]
fn too_long_is_killed() {
  // sleep itself (no shell in between): killing it closes the pipes, so the drain threads end at once.
  let mut cmd = Command::new("sleep");
  cmd.arg("20");
  let t = Instant::now();
  let res = run(cmd, Duration::from_millis(300), None);
  assert!(res.err().unwrap().starts_with("ffmpeg:timeout"));
  assert!(t.elapsed() < Duration::from_secs(10));
}

#[cfg(unix)]
#[test]
fn cancel_stops_it() {
  let flag = AtomicBool::new(true);
  let mut cmd = Command::new("sleep");
  cmd.arg("20");
  assert_eq!(run(cmd, Duration::from_secs(30), Some(&flag)).err(), Some("cancelled".to_string()));
}

#[test]
fn reads_the_last_progress_time() {
  let out = "out_time_us=1000000\nprogress=continue\nout_time_us=3181134\nout_time_ms=3181134\nprogress=end\n";
  assert_eq!(progress_secs(out), Some(3.181134));
  assert_eq!(progress_secs("progress=end\n"), None);
  assert_eq!(progress_secs("out_time_us=N/A\n"), None);
}

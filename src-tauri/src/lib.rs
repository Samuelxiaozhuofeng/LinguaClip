mod ai_stream;
mod android_asr_cmds;
mod android_cmds;
mod android_podcast_cmds;
mod anki;
mod backup;
mod backup_images;
mod backup_kept;
mod bailian;
mod cache;
mod clips;
mod cloud_asr;
mod cloud_pieces;
mod convert;
#[cfg(test)]
mod cloud_live_tests;
mod decode;
mod device;
mod dicts;
mod dicts_import;
mod dicts_meta;
mod dtw;
mod epub;
mod groq;
mod import;
mod import_queue;
mod ja_dict;
mod keep_audio;
mod keep_audio_files;
mod keep_audio_fs;
mod keep_audio_grant;
mod keep_audio_proc;
mod keep_audio_trash;
mod keep_visual;
mod paths;
mod picture;
mod podcast;
mod repeat_fix;
mod shadow;
mod speak_asr;
mod sync_audio;
mod sync_keep_audio;
mod sync_packs;
mod sync_packs_clips;
mod sync_webdav;
mod sync_webdav_io;
mod sync_webdav_xml;
mod tts;
mod tts_article;
mod tts_cache;
mod tts_gec;
mod gpus;
mod web_fetch;
mod whisper_daemon;
mod whisper_setup;
mod asset_fetch;
mod word_order;
mod yt_cookies;
mod yt_tools;
mod yt_update;
mod youtube_window;

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
  #[allow(unused_mut)]
  let mut builder = tauri::Builder::default()
    .plugin(tauri_plugin_dialog::init())
    .plugin(tauri_plugin_fs::init())
    .plugin(tauri_plugin_http::init())
    .plugin(tauri_plugin_opener::init());
  #[cfg(not(mobile))]
  {
    // One-click update from linguaclipapp.com (docs/update.md); only the official build shows it.
    builder = builder
      .plugin(tauri_plugin_updater::Builder::new().build())
      .plugin(tauri_plugin_process::init());
  }
  builder
    .setup(|app| {
      #[cfg(target_os = "android")]
      {
        use tauri::Manager;
        let dir = app.path().app_local_data_dir()?.join("files");
        let _ = std::fs::create_dir_all(&dir);
        for sub in ["media", "clips", "backups", "tmp"] {
          let _ = std::fs::create_dir_all(dir.join(sub));
        }
        paths::init_data_dir(dir);
      }
      dicts::sweep();
      whisper_daemon::cleanup_stale_on_startup();
      if cfg!(debug_assertions) {
        app.handle().plugin(
          tauri_plugin_log::Builder::default()
            .level(log::LevelFilter::Info)
            .build(),
        )?;
      }
      Ok(())
    })
    .invoke_handler(tauri::generate_handler![
      import::start_import,
      import::cancel_import,
      import::open_youtube_login,
      import::youtube_playlist,
      import::probe_import_sizes,
      ai_stream::ai_chat_stream,
      ai_stream::ai_chat_abort,
      anki::anki_request,
      cache::write_cache,
      cache::remove_cache,
      shadow::shadow_transcribe,
      speak_asr::shadow_cancel,
      speak_asr::speak_base_model_status,
      speak_asr::install_speak_base_model,
      speak_asr::cancel_speak_base_model_install,
      tts::tts,
      tts_article::tts_article,
      epub::parse_epub,
      web_fetch::fetch_article_html,
      whisper_setup::import_tools,
      gpus::list_gpus,
      whisper_setup::transcribe_location,
      whisper_daemon::whisper_daemon_status,
      whisper_daemon::whisper_daemon_start,
      whisper_daemon::whisper_daemon_stop,
      ja_dict::ja_dict_status,
      ja_dict::install_ja_dict,
      ja_dict::remove_ja_dict,
      convert::convert_tool_status,
      convert::install_convert_tool,
      convert::probe_video,
      clips::cut_clip,
      clips::sweep_clips,
      clips::clips_info,
      keep_audio::keep_audio_probe,
      keep_audio::keep_audio_ident,
      keep_audio::keep_audio_cut,
      keep_audio::keep_audio_cancel,
      keep_audio::keep_audio_verify,
      keep_audio::keep_audio_commit,
      keep_audio::keep_audio_clean_parts,
      keep_visual::keep_visual_make,
      keep_audio_files::keep_audio_list,
      keep_audio_files::keep_audio_remove,
      keep_audio_trash::keep_audio_where,
      keep_audio_grant::keep_audio_authorize,
      keep_audio_grant::keep_audio_trash,
      keep_audio_grant::keep_audio_presence,
      backup::backup_write,
      backup::backup_stage,
      backup::backup_list,
      backup::backup_read,
      backup::backup_unpack,
      backup::backup_kept_clips,
      backup_kept::backup_kept_audio,
      backup_kept::backup_kept_check,
      backup_kept::backup_write_kept,
      backup_kept::backup_kept_stage,
      backup_kept::backup_kept_promote,
      backup_kept::backup_kept_decode,
      backup::backup_remove,
      device::device_info,
      dicts::dict_list,
      dicts::dict_check,
      dicts::dict_import,
      dicts::dict_download,
      dicts::dict_update,
      dicts::dict_move,
      dicts::dict_remove,
      dicts::dict_lookup,
      dicts::dict_freq_batch,
      android_cmds::android_paths,
      android_cmds::plan_wav_cuts,
      android_cmds::transcribe_prepared_pieces,
      android_cmds::download_podcast_audio,
      android_asr_cmds::android_cancel_job,
      android_asr_cmds::android_reset_job,
      android_asr_cmds::transcribe_plan,
      android_asr_cmds::transcribe_piece,
      android_asr_cmds::transcribe_finalize,
      android_podcast_cmds::download_podcast_audio_stream,
      android_podcast_cmds::android_purge_files,
      android_podcast_cmds::android_sweep_orphans,
      sync_webdav::sync_webdav_test,
      sync_webdav::sync_webdav_list,
      sync_webdav::sync_webdav_get_gz,
      sync_webdav::sync_webdav_put_gz,
      sync_webdav::sync_webdav_delete,
      sync_webdav::sync_upload_picture,
      sync_webdav::sync_webdav_get_bytes,
      sync_packs::sync_upload_clip_pack,
      sync_packs::sync_download_clip_pack,
      sync_packs::sync_write_merge_pack,
      sync_packs::sync_write_merge_json,
      sync_packs::sync_read_merge_pack,
      sync_packs::sync_read_merge_pack_picture,
      sync_packs::sync_unpack_merge_pack,
      sync_packs::sync_rekey_files,
      sync_audio::sync_upload_audio,
      sync_audio::sync_download_audio,
      sync_keep_audio::sync_keep_upload,
      sync_keep_audio::sync_keep_download,
      youtube_window::open_youtube_window,
      youtube_window::youtube_pick_done,
      youtube_window::youtube_pick_error,
      yt_tools::youtube_tool_status,
      yt_tools::install_youtube_tool,
      picture::picture_import_path,
      picture::picture_import_bytes,
      picture::picture_file,
      picture::picture_b64,
      picture::picture_pack_import,
      tts_cache::tts_cache_get,
      tts_cache::tts_cache_put,
      trash_file
    ])
    .on_window_event(|window, event| {
      // The YouTube window hands its picks to the main one, so it closes with it.
      if window.label() == "main" && matches!(event, tauri::WindowEvent::CloseRequested { .. }) {
        youtube_window::close_with_main(tauri::Manager::app_handle(window));
        whisper_daemon::shutdown_on_exit();
      }
    })
    .build(tauri::generate_context!())
    .expect("error while building tauri application")
    .run(|_app, event| {
      if matches!(event, tauri::RunEvent::Exit) {
        whisper_daemon::shutdown_on_exit();
      }
    });
}

// Move a file to the Trash / Recycle Bin (recoverable), with the system's own tool.
#[tauri::command]
fn trash_file(path: String) -> Result<(), String> {
  if !std::path::Path::new(&path).is_file() {
    return Err("not a file".into());
  }
  #[cfg(target_os = "android")]
  {
    let own = paths::own_dir()?.canonicalize().map_err(|e| e.to_string())?;
    let target = std::path::Path::new(&path).canonicalize().map_err(|e| e.to_string())?;
    if !target.starts_with(&own) {
      return Err("outside own dir".into());
    }
    return std::fs::remove_file(&target).map_err(|e| e.to_string());
  }
  #[cfg(not(target_os = "android"))]
  system_trash(std::path::Path::new(&path))
}

// The system Trash / Recycle Bin only; never a permanent delete (trash_file and
// keep_audio_grant::keep_audio_trash share it). The path travels in an env var, never
// spliced into the script. USB sticks and network shares have no Recycle Bin: there
// DeleteFile would delete for good, so only a local fixed drive goes ahead (a network
// path throws, which fails too).
#[cfg(not(target_os = "android"))]
fn system_trash(path: &std::path::Path) -> Result<(), String> {
  #[cfg(not(windows))]
  let out = paths::command("/usr/bin/trash").arg(path).output();
  #[cfg(windows)]
  let out = paths::command("powershell")
    .args([
      "-NoProfile",
      "-NonInteractive",
      "-Command",
      "$d = [System.IO.DriveInfo]::new([System.IO.Path]::GetPathRoot($env:LC_TRASH_PATH)); if ($d.DriveType -ne 'Fixed') { [Console]::Error.Write('no recycle bin on this drive'); exit 3 }; Add-Type -AssemblyName Microsoft.VisualBasic; [Microsoft.VisualBasic.FileIO.FileSystem]::DeleteFile($env:LC_TRASH_PATH, 'OnlyErrorDialogs', 'SendToRecycleBin')",
    ])
    .env("LC_TRASH_PATH", path)
    .output();
  let out = out.map_err(|e| e.to_string())?;
  if out.status.success() {
    Ok(())
  } else {
    Err(String::from_utf8_lossy(&out.stderr).into_owned())
  }
}

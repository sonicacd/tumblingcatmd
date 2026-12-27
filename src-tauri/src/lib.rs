mod atomic_save;
mod document_media;
mod recent_files;
mod windows_associations;

use std::{
    env, fs,
    path::{Path, PathBuf},
    sync::Mutex,
};
use tauri::Manager;
use tauri_plugin_fs::FsExt;

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct InitialFile {
    file_path: String,
    byte_size: u64,
}

#[derive(Default)]
struct OpenedUrls(Mutex<Vec<tauri::Url>>);

fn is_supported_markdown_path(path: &Path) -> bool {
    path.extension()
        .and_then(|extension| extension.to_str())
        .map(|extension| {
            matches!(
                extension.to_ascii_lowercase().as_str(),
                "md" | "markdown" | "mdown" | "mkd" | "txt" | "textpack"
            )
        })
        .unwrap_or(false)
}

fn resolve_initial_file_path(path: &Path) -> Result<Option<PathBuf>, std::io::Error> {
    if !is_supported_markdown_path(path) || !path.is_file() {
        return Ok(None);
    }

    fs::canonicalize(path).map(Some)
}

/// Both text and archive writes use the same authorized, atomic save path.
/// Android document URIs are written through tauri-plugin-fs on the frontend.
async fn write_authorized_file_atomic(
    app: tauri::AppHandle,
    path: PathBuf,
    content: Vec<u8>,
    expected_version: Option<String>,
) -> Result<Option<String>, String> {
    if !path.is_absolute() {
        return Err("拒绝保存到非绝对路径".to_string());
    }
    if !app.fs_scope().is_allowed(&path) {
        return Err(format!("拒绝保存未经授权的路径：{}", path.display()));
    }

    tauri::async_runtime::spawn_blocking(move || {
        atomic_save::write_atomic_if_unchanged(&path, &content, expected_version.as_deref()).map_err(|error| format!("保存文件失败：{error}"))
    })
    .await
    .map_err(|error| format!("保存任务失败：{error}"))?
}

#[tauri::command]
async fn write_text_file_atomic(
    app: tauri::AppHandle,
    path: PathBuf,
    content: String,
    expected_version: Option<String>,
) -> Result<Option<String>, String> {
    write_authorized_file_atomic(app, path, content.into_bytes(), expected_version).await
}

#[tauri::command]
async fn write_binary_file_atomic(
    app: tauri::AppHandle,
    path: PathBuf,
    content: Vec<u8>,
    expected_version: Option<String>,
) -> Result<Option<String>, String> {
    write_authorized_file_atomic(app, path, content, expected_version).await
}

#[tauri::command]
async fn get_document_version(app: tauri::AppHandle, path: PathBuf) -> Result<Option<String>, String> {
    if !path.is_absolute() || !app.fs_scope().is_allowed(&path) {
        return Err("拒绝读取未经授权的文档信息".to_string());
    }
    tauri::async_runtime::spawn_blocking(move || atomic_save::file_version(&path).map_err(|error| error.to_string()))
        .await.map_err(|error| error.to_string())?
}

#[tauri::command]
fn get_initial_file(app: tauri::AppHandle) -> Result<Option<InitialFile>, String> {
    let Some(path) = env::args_os().nth(1).map(PathBuf::from) else {
        return Ok(None);
    };

    let Some(path) = resolve_initial_file_path(&path)
        .map_err(|error| format!("解析启动文件路径失败：{}", error))?
    else {
        return Ok(None);
    };

    let byte_size = fs::metadata(&path)
        .map_err(|error| format!("读取启动文件信息失败：{}", error))?
        .len();
    app.fs_scope()
        .allow_file(&path)
        .map_err(|error| format!("授权读取启动文件失败：{}", error))?;

    Ok(Some(InitialFile {
        file_path: path.to_string_lossy().into_owned(),
        byte_size,
    }))
}

#[tauri::command]
fn take_opened_urls(app: tauri::AppHandle) -> Vec<String> {
    let opened_urls = app.state::<OpenedUrls>();
    let mut urls = opened_urls
        .0
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());

    urls.drain(..).map(|url| url.to_string()).collect()
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let app = tauri::Builder::default()
        .manage(OpenedUrls::default())
        .manage(recent_files::RecentFiles::default())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_fs::init())
        .plugin(tauri_plugin_http::init())
        .plugin(tauri_plugin_clipboard_manager::init())
        .plugin(document_media::init())
        .invoke_handler(tauri::generate_handler![
            get_initial_file,
            get_document_version,
            take_opened_urls,
            write_text_file_atomic,
            write_binary_file_atomic,
            document_media::read_local_image,
            document_media::write_document_image,
            document_media::link_image_folder,
            document_media::open_document_picker,
            document_media::copy_image_clipboard,
            document_media::copy_text_clipboard,
            recent_files::remember_recent_file,
            recent_files::authorize_recent_file,
            recent_files::forget_recent_file,
            recent_files::clear_recent_files,
            windows_associations::register_windows_file_associations,
            windows_associations::open_windows_default_apps
        ])
        .build(tauri::generate_context!())
        .expect("error while building tauri application");

    app.run(|_app, _event| {
        #[cfg(any(target_os = "macos", target_os = "ios", target_os = "android"))]
        if let tauri::RunEvent::Opened { urls } = _event {
            use tauri::Emitter;

            let serialized: Vec<String> = urls.iter().map(ToString::to_string).collect();
            _app.state::<OpenedUrls>()
                .0
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner())
                .extend(urls);
            let _ = _app.emit("opened", serialized);
        }
    });
}

#[cfg(test)]
mod tests {
    use super::{is_supported_markdown_path, resolve_initial_file_path};
    use std::{fs, path::Path, process};

    #[test]
    fn recognizes_supported_markdown_and_text_paths_case_insensitively() {
        for path in [
            "notes.md",
            "README.MARKDOWN",
            "draft.mdown",
            "draft.MKD",
            "plain.txt",
            "图文笔记.textpack",
            "NOTE.TEXTPACK",
        ] {
            assert!(is_supported_markdown_path(Path::new(path)), "{path}");
        }
    }

    #[test]
    fn rejects_paths_without_a_supported_extension() {
        for path in [
            "notes",
            "notes.html",
            "notes.md.exe",
            ".md",
            "archive.zip",
            ".textpack",
        ] {
            assert!(!is_supported_markdown_path(Path::new(path)), "{path}");
        }
    }

    #[test]
    fn resolves_a_relative_initial_file_to_an_absolute_path() {
        let relative_name = format!(".initial-file-path-test-{}.md", process::id());
        let relative_path = Path::new(&relative_name);
        fs::write(relative_path, "test").expect("create relative test file");

        let result = resolve_initial_file_path(relative_path);
        let _ = fs::remove_file(relative_path);

        let resolved = result
            .expect("resolve relative file")
            .expect("supported file should resolve");
        assert!(resolved.is_absolute());
        assert_eq!(resolved.file_name(), relative_path.file_name());
    }

    #[test]
    fn resolves_a_textpack_initial_file_and_preserves_its_bytes() {
        let relative_name = format!(".initial-file-path-test-{}.textpack", process::id());
        let relative_path = Path::new(&relative_name);
        let bytes = [0x50, 0x4b, 0x03, 0x04, 0, 0xff, 0x80];
        fs::write(relative_path, bytes).expect("create binary test file");

        let result = resolve_initial_file_path(relative_path);
        let resolved = result
            .expect("resolve TextPack file")
            .expect("TextPack should resolve");
        let actual = fs::read(&resolved).expect("read binary test file");
        let _ = fs::remove_file(relative_path);

        assert!(resolved.is_absolute());
        assert_eq!(actual, bytes);
    }
}

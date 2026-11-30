use salvo::compression::Compression;
use salvo::http::header::CACHE_CONTROL;
use salvo::http::request::SecureMaxSize;
use salvo::http::HeaderValue;
use salvo::prelude::*;
use salvo::serve_static::StaticDir;
use std::net::SocketAddr;
use std::thread;

use crate::zip_serve::{
    dir_candidates, serve_loader, serve_loader_assets, serve_main_app, serve_underlay,
};
use ai00_x_core::service::config::server_endpoints::{LOCAL_EMBEDDED_SERVER_PORT, LOCAL_HOST};

const SERVER_HOST: &str = LOCAL_HOST;
const SERVER_PORT: u16 = LOCAL_EMBEDDED_SERVER_PORT;

/// 静态资源目录候选：dist 布局（exe 相对优先）兜底 public 布局。
fn static_dir_candidates(rel_from_dist: &str, public_rel: Option<&str>) -> Vec<std::path::PathBuf> {
    let mut list = dir_candidates(rel_from_dist);
    if let Some(rel) = public_rel {
        // public 根在 repo 根（dist 的上一级），基于 exe 目录与 CWD 各推一次。
        if let Ok(exe) = std::env::current_exe() {
            if let Some(dir) = exe.parent() {
                list.push(dir.join("../../public").join(rel));
                list.push(dir.join("../public").join(rel));
            }
        }
        if let Ok(cwd) = std::env::current_dir() {
            list.push(cwd.join("../../../public").join(rel));
            list.push(cwd.join("../public").join(rel));
            list.push(cwd.join("public").join(rel));
        }
    }
    list
}

/// Get the wallpaper data directory (absolute path).
fn wallpaper_dir() -> String {
    dirs::data_dir()
        .unwrap_or_else(|| std::path::PathBuf::from("."))
        .join("Ai00-X")
        .join("wallpapers")
        .to_string_lossy()
        .to_string()
}

/// Get the workspace wallpaper projects directory (under exe dir).
fn workspace_wallpaper_projects_dir() -> String {
    std::env::current_exe()
        .ok()
        .and_then(|p| {
            p.parent()
                .map(|d| d.join("workspaces").join("wallpaper").join("projects"))
        })
        .unwrap_or_else(|| std::path::PathBuf::from("."))
        .to_string_lossy()
        .to_string()
}

fn router() -> Router {
    Router::new()
        .hoop(Compression::new())
        // CORS 挂在 Service 层（见 start_salvo_server）：挂在 Router 上的 hoop
        // 只在「方法匹配到 handler」时才执行，OPTIONS 预检会被路由直接判 405，
        // 跨源 POST（dev 模式 Vite 1422 → 2100 的 `/dsh-api/*`）因此全部失败。
        .push(
            // Ai00-X 内部 API：AI 网关（ai-bridge 插件 LLM 入口）+ 业务回呼（@ai00-x/tools 插件）
            // Salvo 默认 body 上限 64KB（GLOBAL_SECURE_MAX_SIZE），LLM 请求体
            // （system + tools 定义 + 对话历史）轻松超过。与远端 Ai00-Salvo 的
            // BodyLimit max_upload_size 对齐为 50MB（仅本机监听，无滥用风险）。
            Router::with_path("ai00-internal")
                .hoop(SecureMaxSize::new(50 * 1024 * 1024))
                .push(crate::ai_gateway::router())
                .push(crate::internal_api::router()),
        )
        .push(crate::dsh_proxy::router())
        // Verified content-addressed avatar blobs only. The handler re-hashes
        // the complete file and enforces no-store; no filesystem path is exposed.
        .push(
            Router::with_path("aa-avatar/blobs/{*path}")
                .hoop(no_cache)
                .get(crate::aa_avatar::serve_verified_blob),
        )
        .push(
            Router::with_path("underlay/assets/{*path}")
                .hoop(cache_headers)
                .get(
                    StaticDir::new(static_dir_candidates("underlay/assets", None)).auto_list(false),
                ),
        )
        .push(
            Router::with_path("underlay/{*path}")
                .hoop(no_cache)
                .get(serve_underlay),
        )
        .push(
            Router::with_path("main/assets/{*path}")
                .hoop(cache_headers)
                .get(StaticDir::new(static_dir_candidates("main/assets", None)).auto_list(false)),
        )
        .push(
            Router::with_path("main/{*path}")
                .hoop(no_cache)
                .get(serve_main_app),
        )
        .push(
            Router::with_path("shared/{*path}").hoop(cache_headers).get(
                StaticDir::new(static_dir_candidates("shared", Some("shared"))).auto_list(false),
            ),
        )
        .push(
            Router::with_path("assets/{*path}")
                .hoop(cache_headers)
                .get(serve_loader_assets),
        )
        .push(
            Router::with_path("wallpapers/{*path}")
                .hoop(no_cache)
                .get(StaticDir::new([wallpaper_dir()]).auto_list(false)),
        )
        // Plugin static assets: http://127.0.0.1:2100/plugins/{plugin_id}/...
        .push(
            Router::with_path("plugins/{*path}")
                .hoop(no_cache)
                .get(StaticDir::new([crate::api::plugin_api::plugins_dir()]).auto_list(false)),
        )
        // URL: http://127.0.0.1:2100/wallpaper/projects/<uuid>/index.html
        .push(
            Router::with_path("wallpaper/projects/{*path}")
                .hoop(no_cache)
                .get(StaticDir::new([workspace_wallpaper_projects_dir()]).auto_list(false)),
        )
        .push(
            Router::with_path("{*path}")
                .hoop(no_cache)
                .get(serve_loader),
        )
}

/// CORS 中间件：允许所有 origin 访问本地内嵌服务器(2100)。
///
/// 本地服务器只绑定 127.0.0.1，无外部暴露风险，故放行所有 origin。
/// Tauri webview 的 origin 是 tauri.localhost，访问 127.0.0.1:2100 需要 CORS 头。
#[handler]
async fn cors_allow_all(req: &mut Request, res: &mut Response, ctrl: &mut FlowCtrl) {
    res.headers_mut().insert(
        salvo::http::header::ACCESS_CONTROL_ALLOW_ORIGIN,
        HeaderValue::from_static("*"),
    );
    res.headers_mut().insert(
        salvo::http::header::ACCESS_CONTROL_ALLOW_METHODS,
        // 必须含 POST：dev 模式窗口从 Vite(1422) 加载，DSH RPC / 内部 API 全是
        // 跨源 POST（`/dsh-api/*`）；只放行 GET/OPTIONS 时预检被浏览器拒绝，
        // 前端表现为 “Failed to fetch”（选历史任务/会话列表必现）。
        HeaderValue::from_static("GET, POST, PUT, PATCH, DELETE, OPTIONS"),
    );
    res.headers_mut().insert(
        salvo::http::header::ACCESS_CONTROL_ALLOW_HEADERS,
        HeaderValue::from_static("*"),
    );
    // OPTIONS 预检直接返回 204，并 **跳过后续路由**：`/dsh-api/*` 只注册了 POST，
    // 若让请求继续走路由会被判 405，浏览器预检失败 → 跨源 POST 全部报
    // “Failed to fetch”（2026-11-23 dev 模式选历史任务复现）。
    if req.method() == salvo::http::Method::OPTIONS {
        res.status_code(StatusCode::NO_CONTENT);
        ctrl.skip_rest();
    }
}

#[handler]
async fn cache_headers(res: &mut Response) {
    // 错误响应（404 等）绝不长缓存：dev 环境资源短暂缺失时曾把 404 连同
    // immutable 头一起写进 WebView 缓存，资源恢复后窗口仍显示 404 白屏。
    if let Some(code) = res.status_code {
        if !code.is_success() {
            res.headers_mut().insert(
                CACHE_CONTROL,
                HeaderValue::from_static("no-cache, no-store, must-revalidate"),
            );
            return;
        }
    }
    res.headers_mut().insert(
        CACHE_CONTROL,
        HeaderValue::from_static("public, max-age=31536000, immutable"),
    );
}

#[handler]
async fn no_cache(res: &mut Response) {
    res.headers_mut().insert(
        CACHE_CONTROL,
        HeaderValue::from_static("no-cache, no-store, must-revalidate"),
    );
}

/// Must be called from inside the application's Tokio runtime; the server
/// shares that runtime instead of creating a nested one (blocking on a nested
/// runtime panics when constructed from async context).
pub fn start_salvo_server() {
    let addr: SocketAddr = format!("{}:{}", SERVER_HOST, SERVER_PORT).parse().unwrap();
    // Bind on the calling thread *before* Tauri creates the hidden loader
    // window. The window starts loading immediately; if the listener were not
    // bound yet, WebView2 would paint its connection-error page and the user
    // would briefly see "address unreachable" before the app appears.
    let listener = match std::net::TcpListener::bind(addr) {
        Ok(listener) => listener,
        Err(error) => {
            log::error!("[salvo] FAILED TO BIND port {}: {}", SERVER_PORT, error);
            return;
        }
    };
    if let Err(error) = listener.set_nonblocking(true) {
        log::error!(
            "[salvo] FAILED TO CONFIGURE port {}: {}",
            SERVER_PORT,
            error
        );
        return;
    }
    tokio::spawn(async move {
        let listener = match tokio::net::TcpListener::from_std(listener) {
            Ok(listener) => listener,
            Err(error) => {
                log::error!("[salvo] FAILED TO REGISTER listener: {}", error);
                return;
            }
        };
        let acceptor = match salvo::conn::tcp::TcpAcceptor::try_from(listener) {
            Ok(acceptor) => acceptor,
            Err(error) => {
                log::error!("[salvo] FAILED TO CREATE acceptor: {}", error);
                return;
            }
        };
        let service = Service::new(router()).hoop(cors_allow_all);
        log::info!("[salvo] serving at http://{}", addr);
        Server::new(acceptor).serve(service).await;
    });
}

/// Waits until the embedded listener accepts connections. The loader window is
/// revealed only after this succeeds, so a slow first start can never expose a
/// WebView connection-error page.
pub fn wait_until_ready(timeout: std::time::Duration) -> bool {
    let addr: SocketAddr = format!("{}:{}", SERVER_HOST, SERVER_PORT).parse().unwrap();
    let deadline = std::time::Instant::now() + timeout;
    loop {
        if std::net::TcpStream::connect_timeout(&addr, std::time::Duration::from_millis(100))
            .is_ok()
        {
            return true;
        }
        if std::time::Instant::now() >= deadline {
            return false;
        }
        thread::sleep(std::time::Duration::from_millis(25));
    }
}

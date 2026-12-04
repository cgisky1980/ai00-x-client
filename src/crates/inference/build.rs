fn main() {
    let pin = include_str!("../../../llama-version.txt").trim();
    println!("cargo:rerun-if-changed=../../../llama-version.txt");
    println!("cargo:rustc-env=AI00_LLAMA_VERSION={pin}");
    println!("cargo:rerun-if-env-changed=LLAMA_PREBUILT_DIR");
    if let Some(dir) = std::env::var_os("LLAMA_PREBUILT_DIR") {
        let dir = std::path::PathBuf::from(dir)
            .canonicalize()
            .expect("Invalid LLAMA_PREBUILT_DIR");
        let library = format!(
            "{}llama{}",
            std::env::consts::DLL_PREFIX,
            std::env::consts::DLL_SUFFIX
        );
        assert!(
            dir.join(&library).is_file(),
            "Missing {library} in {}",
            dir.display()
        );
        println!("cargo:rustc-env=LLAMA_LIB_DIR={}", dir.display());
    }
}

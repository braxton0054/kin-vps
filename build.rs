fn main() {
    #[cfg(windows)]
    {
        let mut res = winresource::WindowsResource::new();
        res.set_icon("assets/kinvps.ico")
            .set("CompanyName", "KINVPS")
            .set("FileDescription", "KINVPS - VPS Manager (desktop app)")
            .set("ProductName", "KINVPS")
            .set("FileVersion", "1.0.0.0")
            .set("ProductVersion", "1.0.0.0");
        if let Err(e) = res.compile() {
            eprintln!("warning: could not embed the exe icon: {e}");
        }
    }
    println!("cargo:rerun-if-changed=assets/kinvps.ico");
    println!("cargo:rerun-if-changed=build.rs");
}

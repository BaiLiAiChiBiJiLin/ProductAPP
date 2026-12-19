fn main() {
    // The schematic executable supplies its own app configuration and ACL.
    #[cfg(not(feature = "schematic-host"))]
    tauri_build::build()
}

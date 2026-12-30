use std::{env, fs, path::PathBuf};

fn main() {
    napi_build::setup();

    let sources = PathBuf::from(env::var("CARGO_MANIFEST_DIR").unwrap()).join("third-party");
    println!("cargo:rerun-if-changed={}", sources.display());
    assert!(
        sources.join("libdave").is_dir(),
        "third-party sources are missing, run scripts/fetch-dave.sh"
    );
    let openssl = env::var("DEP_OPENSSL_ROOT").expect("openssl-sys must be vendored");
    let out = PathBuf::from(env::var("OUT_DIR").unwrap());
    let prefix = out.join("deps");

    cmake::Config::new(sources.join("nlohmann_json"))
        .out_dir(out.join("nlohmann_json"))
        .define("CMAKE_INSTALL_PREFIX", &prefix)
        .define("JSON_BuildTests", "OFF")
        .build();
    cmake::Config::new(sources.join("mlspp"))
        .out_dir(out.join("mlspp"))
        .define("CMAKE_INSTALL_PREFIX", &prefix)
        .define("CMAKE_PREFIX_PATH", &prefix)
        .define("OPENSSL_ROOT_DIR", &openssl)
        .define("OPENSSL_USE_STATIC_LIBS", "ON")
        .define("BUILD_SHARED_LIBS", "OFF")
        .define("DISABLE_GREASE", "ON")
        .define("MLS_CXX_NAMESPACE", "mlspp")
        .build();
    let targets = ["share", "lib/cmake", "lib64/cmake"]
        .iter()
        .find_map(|dir| fs::read_to_string(prefix.join(dir).join("MLSPP/MLSPPTargets.cmake")).ok())
        .expect("mlspp did not install its CMake targets");
    assert!(targets.contains("WITH_PQ"), "mlspp was built without post-quantum suites");

    let dave = cmake::Config::new(sources.join("libdave/cpp"))
        .out_dir(out.join("libdave"))
        .define("CMAKE_PREFIX_PATH", &prefix)
        .define("OPENSSL_ROOT_DIR", &openssl)
        .define("OPENSSL_USE_STATIC_LIBS", "ON")
        .build_target("libdave")
        .build();

    for dir in ["lib", "lib64"] {
        println!("cargo:rustc-link-search=native={}", prefix.join(dir).display());
    }
    println!("cargo:rustc-link-search=native={}", dave.join("build").display());
    println!("cargo:rustc-link-lib=static:+verbatim=libdave.a");
    for lib in ["mlspp", "mls_vectors", "hpke", "tls_syntax", "bytes"] {
        let installed = ["lib", "lib64"]
            .iter()
            .any(|dir| prefix.join(dir).join(format!("lib{lib}.a")).is_file());
        if installed {
            println!("cargo:rustc-link-lib=static={lib}");
        }
    }
    println!("cargo:rustc-link-lib=static=crypto");
    println!("cargo:rustc-link-lib=dylib=stdc++");
}

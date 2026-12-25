{
  "targets": [
    {
      "target_name": "simmaster_shm_bridge",
      "sources": ["shm_bridge.cc"],
      "cflags_cc": ["-std=c++17", "-O3"],
      "msvs_settings": {
        "VCCLCompilerTool": {
          "AdditionalOptions": ["/std:c++17", "/O2"]
        }
      },
      "conditions": [
        [
          "OS=='linux'",
          {
            "libraries": ["-lrt"]
          }
        ]
      ]
    }
  ]
}

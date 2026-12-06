{
  "targets": [
    {
      "target_name": "clipboard_win32",
      "sources": ["src/clipboard_win32.cc"],
      "conditions": [
        [
          "OS=='win'",
          {
            "defines": ["UNICODE", "_UNICODE"],
            "libraries": ["user32.lib", "advapi32.lib"]
          }
        ]
      ]
    }
  ]
}

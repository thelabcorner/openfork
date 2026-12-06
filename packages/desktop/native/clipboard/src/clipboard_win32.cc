// Native Windows clipboard helper for OpenFork's authenticated desktop host.
//
// This addon is deliberately small and synchronous. It owns exactly one
// documented Win32 clipboard ownership window:
//
//   OpenClipboard -> GetClipboardSequenceNumber (revision precondition)
//                 -> EnumClipboardFormats (rich-format denial)
//                 -> stage CF_UNICODETEXT memory
//                 -> EmptyClipboard
//                 -> SetClipboardData(CF_UNICODETEXT)
//                 -> CloseClipboard
//
// The compare step and the replacement step happen under the same lock, so a
// successful write is a real compare-and-set at the OS clipboard owner, not a
// sequence-number guess. It never shells out and never writes payload bytes to
// argv, environment variables, temp files or logs.
//
// It intentionally does not decode HTML/RTF/files/custom formats. Any format
// outside the plain-text allowlist is reported as rich so the caller can require
// explicit replacement approval before anything is emptied.

#include <node_api.h>

#include <windows.h>
#include <sddl.h>

#include <cstdint>
#include <cstring>
#include <mutex>
#include <string>
#include <vector>

namespace {

constexpr int kOpenAttempts = 8;
constexpr DWORD kOpenRetryDelayMs = 5;
constexpr int64_t kHardMaxWriteBytes = 64 * 1024;

static_assert(sizeof(WCHAR) == sizeof(char16_t), "Windows clipboard text is UTF-16");

// --- tiny N-API helpers ----------------------------------------------------

napi_value NewObject(napi_env env) {
  napi_value value = nullptr;
  if (napi_create_object(env, &value) != napi_ok) return nullptr;
  return value;
}

void Set(napi_env env, napi_value object, const char* key, napi_value value) {
  if (object == nullptr || value == nullptr) return;
  napi_set_named_property(env, object, key, value);
}

void SetBool(napi_env env, napi_value object, const char* key, bool value) {
  napi_value v = nullptr;
  if (napi_get_boolean(env, value, &v) == napi_ok) Set(env, object, key, v);
}

void SetNumber(napi_env env, napi_value object, const char* key, double value) {
  napi_value v = nullptr;
  if (napi_create_double(env, value, &v) == napi_ok) Set(env, object, key, v);
}

void SetUtf8(napi_env env, napi_value object, const char* key, const char* value) {
  napi_value v = nullptr;
  if (napi_create_string_utf8(env, value, NAPI_AUTO_LENGTH, &v) == napi_ok) Set(env, object, key, v);
}

void SetWide(napi_env env, napi_value object, const char* key, const std::wstring& value) {
  napi_value v = nullptr;
  if (napi_create_string_utf16(env, reinterpret_cast<const char16_t*>(value.data()), value.size(), &v) == napi_ok) {
    Set(env, object, key, v);
  }
}

bool GetProperty(napi_env env, napi_value object, const char* key, napi_value* out) {
  bool has = false;
  if (napi_has_named_property(env, object, key, &has) != napi_ok || !has) return false;
  return napi_get_named_property(env, object, key, out) == napi_ok;
}

bool ReadWide(napi_env env, napi_value value, std::wstring* out) {
  size_t length = 0;
  if (napi_get_value_string_utf16(env, value, nullptr, 0, &length) != napi_ok) return false;
  std::vector<char16_t> buffer(length + 1, u'\0');
  size_t copied = 0;
  if (napi_get_value_string_utf16(env, value, buffer.data(), buffer.size(), &copied) != napi_ok) return false;
  out->assign(reinterpret_cast<const wchar_t*>(buffer.data()), copied);
  return true;
}

bool ReadOptionalWide(napi_env env, napi_value object, const char* key, bool* present, std::wstring* out) {
  *present = false;
  out->clear();
  napi_value value = nullptr;
  if (!GetProperty(env, object, key, &value)) return true;
  napi_valuetype type = napi_undefined;
  if (napi_typeof(env, value, &type) != napi_ok) return false;
  if (type == napi_undefined || type == napi_null) return true;
  if (type != napi_string) return false;
  if (!ReadWide(env, value, out)) return false;
  *present = true;
  return true;
}

bool ReadBool(napi_env env, napi_value object, const char* key, bool fallback) {
  napi_value value = nullptr;
  if (!GetProperty(env, object, key, &value)) return fallback;
  bool result = fallback;
  if (napi_get_value_bool(env, value, &result) != napi_ok) return fallback;
  return result;
}

bool ReadInt64(napi_env env, napi_value value, int64_t* out) {
  napi_valuetype type = napi_undefined;
  if (napi_typeof(env, value, &type) != napi_ok || type != napi_number) return false;
  return napi_get_value_int64(env, value, out) == napi_ok;
}

// --- Windows helpers -------------------------------------------------------

enum class Utf8Scan { Ok, Invalid, Exceeded };

// Bounded incremental UTF-8 measurement. Never allocates, and stops at the
// first byte past `limit`, so a hostile oversized clipboard item cannot force a
// whole-item copy/scan merely to discover it is too large. Invalid surrogate
// sequences fail closed instead of being replaced or truncated.
Utf8Scan MeasureUtf8(const WCHAR* text, size_t units, int64_t limit, int64_t* out) {
  int64_t total = 0;
  for (size_t i = 0; i < units; ++i) {
    const uint32_t code = static_cast<uint32_t>(text[i]);
    if (code >= 0xD800 && code <= 0xDBFF) {
      if (i + 1 >= units) return Utf8Scan::Invalid;
      const uint32_t low = static_cast<uint32_t>(text[i + 1]);
      if (low < 0xDC00 || low > 0xDFFF) return Utf8Scan::Invalid;
      ++i;
      total += 4;
    } else if (code >= 0xDC00 && code <= 0xDFFF) {
      return Utf8Scan::Invalid;
    } else if (code < 0x80) {
      total += 1;
    } else if (code < 0x800) {
      total += 2;
    } else {
      total += 3;
    }
    if (total > limit) {
      *out = total;
      return Utf8Scan::Exceeded;
    }
  }
  *out = total;
  return Utf8Scan::Ok;
}

DWORD CurrentSessionId() {
  DWORD session = 0;
  if (!ProcessIdToSessionId(GetCurrentProcessId(), &session)) return 0;
  return session;
}

std::wstring RevisionFor(UINT sequence) {
  return L"win32:1:" + std::to_wstring(static_cast<unsigned long>(CurrentSessionId())) + L":" +
         std::to_wstring(static_cast<unsigned long>(sequence));
}

bool IsPlainTextFormat(UINT format) {
  // Plain clipboard text may legitimately carry CF_LOCALE plus ANSI variants.
  // Anything else (HTML, RTF, file drops, images, registered formats) is rich.
  return format == CF_UNICODETEXT || format == CF_TEXT || format == CF_OEMTEXT || format == CF_LOCALE;
}

// --- hidden clipboard owner window ----------------------------------------
//
// OpenClipboard(NULL) leaves the clipboard without an owning window.
// EmptyClipboard then assigns ownership to NULL, and a following
// SetClipboardData can fail. A real hidden top-level HWND keeps ownership valid
// for the whole OpenClipboard -> EmptyClipboard -> SetClipboardData window.

constexpr wchar_t kOwnerWindowClass[] = L"OpenForkClipboardOwnerWindow";

std::mutex g_owner_mutex;
HWND g_owner_window = nullptr;

LRESULT CALLBACK OwnerWindowProc(HWND window, UINT message, WPARAM wparam, LPARAM lparam) {
  return DefWindowProcW(window, message, wparam, lparam);
}

HWND EnsureOwnerWindow(DWORD* error) {
  std::lock_guard<std::mutex> guard(g_owner_mutex);
  if (g_owner_window != nullptr && IsWindow(g_owner_window)) return g_owner_window;

  HINSTANCE instance = GetModuleHandleW(nullptr);
  WNDCLASSEXW window_class = {};
  window_class.cbSize = sizeof(window_class);
  window_class.lpfnWndProc = OwnerWindowProc;
  window_class.hInstance = instance;
  window_class.lpszClassName = kOwnerWindowClass;
  if (!RegisterClassExW(&window_class)) {
    const DWORD registered = GetLastError();
    if (registered != ERROR_CLASS_ALREADY_EXISTS) {
      if (error != nullptr) *error = registered;
      return nullptr;
    }
  }

  // WS_OVERLAPPED without WS_VISIBLE: a real top-level owner that is never
  // shown. A message-only window is not used because clipboard ownership can
  // emit owner-directed messages and a normal hidden window is the broadly
  // compatible owner across Windows versions.
  HWND window = CreateWindowExW(0, kOwnerWindowClass, L"OpenFork Clipboard", WS_OVERLAPPED, 0, 0, 0, 0, nullptr,
                                nullptr, instance, nullptr);
  if (window == nullptr) {
    if (error != nullptr) *error = GetLastError();
    return nullptr;
  }
  g_owner_window = window;
  return window;
}

void DestroyOwnerWindow() {
  std::lock_guard<std::mutex> guard(g_owner_mutex);
  if (g_owner_window != nullptr) {
    DestroyWindow(g_owner_window);
    g_owner_window = nullptr;
  }
}

void CleanupOwnerWindow(void*) { DestroyOwnerWindow(); }

class ClipboardLock {
 public:
  explicit ClipboardLock(HWND owner) {
    if (owner == nullptr) {
      last_error_ = ERROR_INVALID_WINDOW_HANDLE;
      return;
    }
    for (int attempt = 0; attempt < kOpenAttempts; ++attempt) {
      if (OpenClipboard(owner)) {
        opened_ = true;
        return;
      }
      last_error_ = GetLastError();
      if (last_error_ != ERROR_ACCESS_DENIED) return;
      Sleep(kOpenRetryDelayMs);
    }
    last_error_ = ERROR_ACCESS_DENIED;
  }

  ~ClipboardLock() {
    if (opened_) CloseClipboard();
  }

  ClipboardLock(const ClipboardLock&) = delete;
  ClipboardLock& operator=(const ClipboardLock&) = delete;

  bool opened() const { return opened_; }
  DWORD last_error() const { return last_error_; }

 private:
  bool opened_ = false;
  DWORD last_error_ = 0;
};

napi_value Status(napi_env env, const char* status) {
  napi_value object = NewObject(env);
  SetUtf8(env, object, "status", status);
  return object;
}

napi_value StatusWithRevision(napi_env env, const char* status, const std::wstring& revision) {
  napi_value object = Status(env, status);
  SetWide(env, object, "revision", revision);
  return object;
}

napi_value StatusUnavailable(napi_env env, DWORD error) {
  napi_value object = Status(env, "unavailable");
  SetNumber(env, object, "win32Error", static_cast<double>(error));
  return object;
}

// --- exports ---------------------------------------------------------------

napi_value BuildInfo(napi_env env, napi_callback_info) {
  napi_value object = NewObject(env);
  SetUtf8(env, object, "addon", "openfork-clipboard-win32");
  SetUtf8(env, object, "abi", "napi");
  SetNumber(env, object, "revisionProtocol", 1);
  SetUtf8(env, object, "status", "ok");
  return object;
}

napi_value Identity(napi_env env, napi_callback_info) {
  napi_value object = NewObject(env);

  DWORD session = CurrentSessionId();
  if (session == 0) {
    SetBool(env, object, "ok", false);
    SetUtf8(env, object, "error", "non-interactive-session");
    return object;
  }

  std::wstring sid;
  HANDLE token = nullptr;
  if (OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &token)) {
    DWORD required = 0;
    GetTokenInformation(token, TokenUser, nullptr, 0, &required);
    if (required > 0) {
      std::vector<BYTE> buffer(required);
      DWORD written = 0;
      if (GetTokenInformation(token, TokenUser, buffer.data(), required, &written)) {
        auto* user = reinterpret_cast<TOKEN_USER*>(buffer.data());
        LPWSTR text = nullptr;
        if (ConvertSidToStringSidW(user->User.Sid, &text) && text != nullptr) {
          sid.assign(text);
          LocalFree(text);
        }
      }
    }
    CloseHandle(token);
  }

  if (sid.empty()) {
    SetBool(env, object, "ok", false);
    SetUtf8(env, object, "error", "identity-unavailable");
    return object;
  }

  SetBool(env, object, "ok", true);
  SetWide(env, object, "userSID", sid);
  SetWide(env, object, "sessionId", std::to_wstring(static_cast<unsigned long>(session)));
  return object;
}

napi_value Readiness(napi_env env, napi_callback_info) {
  napi_value object = NewObject(env);
  // Readiness must not probe clipboard content or formats. Identity/admission
  // is enforced by the authenticated backend before this is ever consulted.
  SetBool(env, object, "ready", true);
  SetBool(env, object, "read", true);
  SetBool(env, object, "write", true);
  return object;
}

// Observe only the opaque sequence after write approval; this never opens or
// decodes the clipboard. Replacement compares it while holding OpenClipboard.
napi_value CurrentRevision(napi_env env, napi_callback_info) {
  napi_value revision = nullptr;
  if (CurrentSessionId() == 0) {
    napi_get_null(env, &revision);
    return revision;
  }
  const std::wstring value = RevisionFor(GetClipboardSequenceNumber());
  if (napi_create_string_utf16(env, reinterpret_cast<const char16_t*>(value.data()), value.size(), &revision) != napi_ok)
    napi_get_null(env, &revision);
  return revision;
}

napi_value ReadText(napi_env env, napi_callback_info info) {
  size_t argc = 1;
  napi_value args[1] = {nullptr};
  napi_get_cb_info(env, info, &argc, args, nullptr, nullptr);

  int64_t max_bytes = 16 * 1024;
  if (argc >= 1 && args[0] != nullptr) {
    if (!ReadInt64(env, args[0], &max_bytes) || max_bytes < 1) {
      return Status(env, "unavailable");
    }
  }

  DWORD owner_error = 0;
  HWND owner = EnsureOwnerWindow(&owner_error);
  if (owner == nullptr) return StatusUnavailable(env, owner_error);
  ClipboardLock lock(owner);
  if (!lock.opened()) {
    if (lock.last_error() == ERROR_ACCESS_DENIED) return Status(env, "busy");
    return StatusUnavailable(env, lock.last_error());
  }

  // Coherent snapshot: sequence number and format enumeration are observed
  // while ownership is held.
  const UINT sequence = GetClipboardSequenceNumber();
  bool has_any = false;
  bool has_text = false;
  for (UINT format = EnumClipboardFormats(0); format != 0; format = EnumClipboardFormats(format)) {
    has_any = true;
    if (format == CF_UNICODETEXT) has_text = true;
  }
  if (!has_any) return Status(env, "empty");
  if (!has_text) return Status(env, "non-text");

  HANDLE handle = GetClipboardData(CF_UNICODETEXT);
  if (handle == nullptr) return Status(env, "non-text");
  const SIZE_T bytes = GlobalSize(handle);
  if (bytes < sizeof(WCHAR)) return Status(env, "empty");

  auto* data = static_cast<WCHAR*>(GlobalLock(handle));
  if (data == nullptr) return StatusUnavailable(env, GetLastError());

  size_t units = bytes / sizeof(WCHAR);
  while (units > 0 && data[units - 1] == 0) --units;

  int64_t byte_count = 0;
  const Utf8Scan scan = MeasureUtf8(data, units, max_bytes, &byte_count);
  if (scan == Utf8Scan::Invalid) {
    GlobalUnlock(handle);
    return Status(env, "non-text");
  }
  if (scan == Utf8Scan::Exceeded) {
    GlobalUnlock(handle);
    napi_value oversize = Status(env, "oversized");
    SetNumber(env, oversize, "byteCount", static_cast<double>(byte_count));
    return oversize;
  }

  napi_value text = nullptr;
  const bool created = napi_create_string_utf16(env, reinterpret_cast<const char16_t*>(data), units, &text) == napi_ok;
  GlobalUnlock(handle);
  if (!created) return StatusUnavailable(env, GetLastError());

  napi_value object = Status(env, "text");
  Set(env, object, "text", text);
  SetNumber(env, object, "byteCount", static_cast<double>(byte_count));
  SetWide(env, object, "revision", RevisionFor(sequence));
  return object;
}

napi_value ReplaceText(napi_env env, napi_callback_info info) {
  size_t argc = 1;
  napi_value args[1] = {nullptr};
  napi_get_cb_info(env, info, &argc, args, nullptr, nullptr);

  if (argc < 1 || args[0] == nullptr) return Status(env, "failed-before-commit");
  napi_valuetype type = napi_undefined;
  if (napi_typeof(env, args[0], &type) != napi_ok || type != napi_object) {
    return Status(env, "failed-before-commit");
  }

  napi_value text_value = nullptr;
  if (!GetProperty(env, args[0], "text", &text_value)) return Status(env, "failed-before-commit");
  std::wstring text;
  if (!ReadWide(env, text_value, &text)) return Status(env, "failed-before-commit");

  bool has_expected = false;
  std::wstring expected;
  if (!ReadOptionalWide(env, args[0], "expectedRevision", &has_expected, &expected)) {
    return Status(env, "failed-before-commit");
  }
  const bool allow_rich = ReadBool(env, args[0], "allowRichOverwrite", false);

  // Validate and stage before touching the current clipboard item.
  if (text.empty() || text.find(L'\0') != std::wstring::npos) {
    return Status(env, "failed-before-commit");
  }
  int64_t utf8_bytes = 0;
  if (MeasureUtf8(text.data(), text.size(), kHardMaxWriteBytes, &utf8_bytes) != Utf8Scan::Ok) {
    return Status(env, "failed-before-commit");
  }

  DWORD owner_error = 0;
  HWND owner = EnsureOwnerWindow(&owner_error);
  if (owner == nullptr) return StatusUnavailable(env, owner_error);
  ClipboardLock lock(owner);
  if (!lock.opened()) {
    if (lock.last_error() == ERROR_ACCESS_DENIED) return Status(env, "busy");
    return StatusUnavailable(env, lock.last_error());
  }

  const UINT sequence = GetClipboardSequenceNumber();
  const std::wstring current = RevisionFor(sequence);

  // Revision precondition is evaluated inside the same ownership window that
  // will replace the item. A stale revision never empties anything.
  if (has_expected && expected != current) return StatusWithRevision(env, "changed", current);

  bool rich = false;
  for (UINT format = EnumClipboardFormats(0); format != 0; format = EnumClipboardFormats(format)) {
    if (!IsPlainTextFormat(format)) {
      rich = true;
      break;
    }
  }
  if (rich && !allow_rich) return StatusWithRevision(env, "rich-overwrite-required", current);

  const SIZE_T allocation = (text.size() + 1) * sizeof(WCHAR);
  HGLOBAL staged = GlobalAlloc(GMEM_MOVEABLE | GMEM_ZEROINIT, allocation);
  if (staged == nullptr) return Status(env, "failed-before-commit");

  void* staged_data = GlobalLock(staged);
  if (staged_data == nullptr) {
    GlobalFree(staged);
    return Status(env, "failed-before-commit");
  }
  std::memcpy(staged_data, text.data(), text.size() * sizeof(WCHAR));
  static_cast<WCHAR*>(staged_data)[text.size()] = 0;
  GlobalUnlock(staged);

  if (!EmptyClipboard()) {
    GlobalFree(staged);
    return Status(env, "failed-before-commit");
  }

  if (!SetClipboardData(CF_UNICODETEXT, staged)) {
    // The previous item is already gone. Report partial; never claim the old
    // content survived and never retry automatically.
    GlobalFree(staged);
    return Status(env, "partial");
  }
  // Ownership of `staged` transferred to the clipboard on success.

  const UINT committed_sequence = GetClipboardSequenceNumber();
  return StatusWithRevision(env, "committed", RevisionFor(committed_sequence));
}

napi_value OwnerWindow(napi_env env, napi_callback_info) {
  DWORD error = 0;
  HWND window = EnsureOwnerWindow(&error);
  napi_value object = NewObject(env);
  SetBool(env, object, "ready", window != nullptr);
  SetUtf8(env, object, "kind", "hidden-top-level");
  if (window == nullptr) SetNumber(env, object, "win32Error", static_cast<double>(error));
  return object;
}

napi_value Init(napi_env env, napi_value exports) {
  napi_add_env_cleanup_hook(env, CleanupOwnerWindow, nullptr);
  napi_property_descriptor descriptors[] = {
      {"buildInfo", nullptr, BuildInfo, nullptr, nullptr, nullptr, napi_default, nullptr},
      {"ownerWindow", nullptr, OwnerWindow, nullptr, nullptr, nullptr, napi_default, nullptr},
      {"identity", nullptr, Identity, nullptr, nullptr, nullptr, napi_default, nullptr},
      {"readiness", nullptr, Readiness, nullptr, nullptr, nullptr, napi_default, nullptr},
      {"currentRevision", nullptr, CurrentRevision, nullptr, nullptr, nullptr, napi_default, nullptr},
      {"readText", nullptr, ReadText, nullptr, nullptr, nullptr, napi_default, nullptr},
      {"replaceText", nullptr, ReplaceText, nullptr, nullptr, nullptr, napi_default, nullptr},
  };
  napi_define_properties(env, exports, sizeof(descriptors) / sizeof(descriptors[0]), descriptors);
  return exports;
}

}  // namespace

NAPI_MODULE(clipboard_win32, Init)

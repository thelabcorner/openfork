// OpenFork Windows N-API host-executable delay-load hook.
// Equivalent in purpose to node-gyp's MIT-licensed win_delay_load_hook.cc:
// node.lib names node.exe, but packaged Electron runs under OpenFork Dev.exe,
// OpenFork.exe or a channel-specific executable name. Resolve N-API exports
// from the process's real module instead of loading a nonexistent node.exe.
// This hook does not access clipboard data.
#ifdef _MSC_VER
#ifndef WIN32_LEAN_AND_MEAN
#define WIN32_LEAN_AND_MEAN
#endif
#include <windows.h>
#include <delayimp.h>
#include <string.h>

static FARPROC WINAPI openfork_node_delay_hook(unsigned int event, DelayLoadInfo* info) {
  if (event != dliNotePreLoadLibrary || info == nullptr || info->szDll == nullptr) return nullptr;
  if (_stricmp(info->szDll, "node.exe") != 0) return nullptr;
  HMODULE runtime = GetModuleHandleW(L"libnode.dll");
  if (runtime == nullptr) runtime = GetModuleHandleW(nullptr);
  return reinterpret_cast<FARPROC>(runtime);
}

decltype(__pfnDliNotifyHook2) __pfnDliNotifyHook2 = openfork_node_delay_hook;
#endif

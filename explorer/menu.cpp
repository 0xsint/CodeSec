// "Open with CodeSec" in the first right-click menu of Windows 11. Explorer only takes entries there
// from a DLL with an IExplorerCommand that belongs to a package (AppxManifest.xml). It runs in a
// process of its own (dllhost), not in Explorer. app.txt beside the DLL says where CodeSec is;
// explorer-menu.js writes it.
#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#include <shlobj.h>
#include <shlwapi.h>
#include <new>
#include <string>

static const CLSID ID = {0x5e0c7d1a, 0x3b52, 0x4c8e, {0x9f, 0x41, 0x7a, 0xc6, 0x1d, 0x28, 0xe5, 0xb3}};
static HMODULE self;
static long live;

static std::wstring appPath() {
  wchar_t at[MAX_PATH * 2];
  DWORD n = GetModuleFileNameW(self, at, ARRAYSIZE(at));
  if (!n || n == ARRAYSIZE(at)) return L"";
  std::wstring file(at);
  file = file.substr(0, file.find_last_of(L'\\')) + L"\\app.txt";
  HANDLE h = CreateFileW(file.c_str(), GENERIC_READ, FILE_SHARE_READ, nullptr, OPEN_EXISTING, 0, nullptr);
  if (h == INVALID_HANDLE_VALUE) return L"";
  char text[4096];
  DWORD got = 0;
  ReadFile(h, text, sizeof text, &got, nullptr);
  CloseHandle(h);
  std::wstring out(MultiByteToWideChar(CP_UTF8, 0, text, got, nullptr, 0), 0);
  MultiByteToWideChar(CP_UTF8, 0, text, got, &out[0], (int)out.size());
  return GetFileAttributesW(out.c_str()) == INVALID_FILE_ATTRIBUTES ? L"" : out;
}

static HRESULT open(const std::wstring &app, std::wstring target) {
  // A backslash before the closing quote would take the quote with it: "C:\" has to be "C:\\".
  if (!target.empty() && target.back() == L'\\') target += L'\\';
  std::wstring line = L"\"" + app + L"\" \"" + target + L"\"";
  // Without this CodeSec would run as a part of this small package.
  SIZE_T size = 0;
  InitializeProcThreadAttributeList(nullptr, 1, 0, &size);
  std::string room(size, 0);
  auto list = reinterpret_cast<LPPROC_THREAD_ATTRIBUTE_LIST>(&room[0]);
  DWORD policy = PROCESS_CREATION_DESKTOP_APP_BREAKAWAY_ENABLE_PROCESS_TREE;
  if (!InitializeProcThreadAttributeList(list, 1, 0, &size)) return HRESULT_FROM_WIN32(GetLastError());
  UpdateProcThreadAttribute(list, 0, PROC_THREAD_ATTRIBUTE_DESKTOP_APP_POLICY, &policy, sizeof policy, nullptr, nullptr);
  STARTUPINFOEXW start = {};
  start.StartupInfo.cb = sizeof start;
  start.lpAttributeList = list;
  PROCESS_INFORMATION made = {};
  std::wstring folder = app.substr(0, app.find_last_of(L'\\'));
  AllowSetForegroundWindow(ASFW_ANY);
  BOOL ok = CreateProcessW(app.c_str(), &line[0], nullptr, nullptr, FALSE, EXTENDED_STARTUPINFO_PRESENT, nullptr, folder.c_str(), &start.StartupInfo, &made);
  HRESULT hr = ok ? S_OK : HRESULT_FROM_WIN32(GetLastError());
  DeleteProcThreadAttributeList(list);
  if (ok) { CloseHandle(made.hThread); CloseHandle(made.hProcess); }
  return hr;
}

class Command : public IExplorerCommand, public IObjectWithSite {
  long refs = 1;
  IUnknown *site = nullptr;
  ~Command() { if (site) site->Release(); InterlockedDecrement(&live); }

  /** The folder that is open, for a click on its empty space, if Explorer does not pass it. */
  HRESULT openFolder(IShellItem **item) {
    IServiceProvider *services = nullptr;
    IFolderView *view = nullptr;
    HRESULT hr = site ? site->QueryInterface(IID_PPV_ARGS(&services)) : E_FAIL;
    if (SUCCEEDED(hr)) { hr = services->QueryService(SID_SFolderView, IID_PPV_ARGS(&view)); services->Release(); }
    if (SUCCEEDED(hr)) { hr = view->GetFolder(IID_PPV_ARGS(item)); view->Release(); }
    return hr;
  }

public:
  Command() { InterlockedIncrement(&live); }
  IFACEMETHODIMP QueryInterface(REFIID iid, void **out) override {
    static const QITAB table[] = {QITABENT(Command, IExplorerCommand), QITABENT(Command, IObjectWithSite), {0}};
    return QISearch(this, table, iid, out);
  }
  IFACEMETHODIMP_(ULONG) AddRef() override { return InterlockedIncrement(&refs); }
  IFACEMETHODIMP_(ULONG) Release() override { long n = InterlockedDecrement(&refs); if (!n) delete this; return n; }

  IFACEMETHODIMP GetTitle(IShellItemArray *, LPWSTR *out) override { return SHStrDupW(L"Open with CodeSec", out); }
  IFACEMETHODIMP GetIcon(IShellItemArray *, LPWSTR *out) override { *out = nullptr; std::wstring app = appPath(); return app.empty() ? E_FAIL : SHStrDupW((app + L",0").c_str(), out); }
  IFACEMETHODIMP GetToolTip(IShellItemArray *, LPWSTR *out) override { *out = nullptr; return E_NOTIMPL; }
  IFACEMETHODIMP GetCanonicalName(GUID *out) override { *out = ID; return S_OK; }
  IFACEMETHODIMP GetState(IShellItemArray *, BOOL, EXPCMDSTATE *out) override { *out = appPath().empty() ? ECS_HIDDEN : ECS_ENABLED; return S_OK; }
  IFACEMETHODIMP GetFlags(EXPCMDFLAGS *out) override { *out = ECF_DEFAULT; return S_OK; }
  IFACEMETHODIMP EnumSubCommands(IEnumExplorerCommand **out) override { *out = nullptr; return E_NOTIMPL; }
  IFACEMETHODIMP Invoke(IShellItemArray *items, IBindCtx *) override {
    std::wstring app = appPath();
    if (app.empty()) return E_FAIL;
    IShellItem *item = nullptr;
    DWORD count = 0;
    if (items) items->GetCount(&count);
    HRESULT hr = count ? items->GetItemAt(0, &item) : openFolder(&item);
    if (FAILED(hr)) return hr;
    LPWSTR name = nullptr;
    hr = item->GetDisplayName(SIGDN_FILESYSPATH, &name);
    item->Release();
    if (FAILED(hr)) return hr;
    hr = open(app, name);
    CoTaskMemFree(name);
    return hr;
  }

  IFACEMETHODIMP SetSite(IUnknown *now) override { if (now) now->AddRef(); if (site) site->Release(); site = now; return S_OK; }
  IFACEMETHODIMP GetSite(REFIID iid, void **out) override { *out = nullptr; return site ? site->QueryInterface(iid, out) : E_FAIL; }
};

class Factory : public IClassFactory { // one for all, never freed
public:
  IFACEMETHODIMP QueryInterface(REFIID iid, void **out) override {
    static const QITAB table[] = {QITABENT(Factory, IClassFactory), {0}};
    return QISearch(this, table, iid, out);
  }
  IFACEMETHODIMP_(ULONG) AddRef() override { return 2; }
  IFACEMETHODIMP_(ULONG) Release() override { return 1; }
  IFACEMETHODIMP CreateInstance(IUnknown *outer, REFIID iid, void **out) override {
    *out = nullptr;
    if (outer) return CLASS_E_NOAGGREGATION;
    Command *made = new (std::nothrow) Command();
    if (!made) return E_OUTOFMEMORY;
    HRESULT hr = made->QueryInterface(iid, out);
    made->Release();
    return hr;
  }
  IFACEMETHODIMP LockServer(BOOL lock) override { if (lock) InterlockedIncrement(&live); else InterlockedDecrement(&live); return S_OK; }
};
static Factory factory;

STDAPI DllGetClassObject(REFCLSID id, REFIID iid, void **out) { *out = nullptr; return IsEqualCLSID(id, ID) ? factory.QueryInterface(iid, out) : CLASS_E_CLASSNOTAVAILABLE; }
STDAPI DllCanUnloadNow() { return live ? S_FALSE : S_OK; }
BOOL APIENTRY DllMain(HMODULE module, DWORD why, LPVOID) { if (why == DLL_PROCESS_ATTACH) { self = module; DisableThreadLibraryCalls(module); } return TRUE; }

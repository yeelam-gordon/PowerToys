// Copyright (c) Microsoft Corporation
// The Microsoft Corporation licenses this file to you under the MIT license.
// See the LICENSE file in the project root for more information.

#include <optional>
#include <common/utils/elevation.h>
#include <CppUnitTest.h>

using Microsoft::VisualStudio::CppUnitTestFramework::Assert;

std::shared_ptr<spdlog::logger> Logger::logger = spdlog::default_logger();

namespace
{
    struct Context
    {
        bool differentUser = false;
        bool elevated = false;
        bool unknown = false;
        DWORD session = 1;
    };

    struct LaunchState
    {
        Context caller, parent, child;
        bool inspectingChild = false;
        bool shellAvailable = true;
        bool useRealSearch = false;
        bool executableAvailable = true;
        bool resumeSucceeds = true;
        bool exitQuerySucceeds = true;
        bool resumed = false;
        bool waited = false;
        bool terminated = false;
        int launches = 0;
        DWORD launchError = ERROR_SUCCESS;
        DWORD waitResult = WAIT_OBJECT_0;
        DWORD exitCode = 37;
        HANDLE callerToken = nullptr;
        HANDLE childProcess = nullptr;
        HANDLE childThread = nullptr;
        BYTE sameSid[SECURITY_MAX_SID_SIZE]{};
        BYTE otherSid[SECURITY_MAX_SID_SIZE]{};
        std::wstring executable = L"C:\\Custom PowerShell\\pwsh.exe";
        std::wstring launchedExecutable, arguments;
    } state;

    BOOL WINAPI OpenToken(HANDLE process, DWORD, PHANDLE token)
    {
        *token = CreateEventW(nullptr, TRUE, TRUE, nullptr);
        if (process == GetCurrentProcess())
            state.callerToken = *token;
        else
            state.inspectingChild = process == state.childProcess;
        return *token != nullptr;
    }

    BOOL WINAPI TokenInformation(HANDLE token, TOKEN_INFORMATION_CLASS information, LPVOID value, DWORD, PDWORD)
    {
        const auto& context = token == state.callerToken ? state.caller : (state.inspectingChild ? state.child : state.parent);
        if (context.unknown)
            return FALSE;
        switch (information)
        {
        case TokenElevation:
            static_cast<TOKEN_ELEVATION*>(value)->TokenIsElevated = context.elevated;
            return TRUE;
        case TokenSessionId:
            *static_cast<DWORD*>(value) = context.session;
            return TRUE;
        case TokenUser:
            static_cast<TOKEN_USER*>(value)->User.Sid = context.differentUser ? state.otherSid : state.sameSid;
            return TRUE;
        default:
            Assert::Fail(L"Unexpected token query");
        }
    }

    DWORD WINAPI FindPowerShell(LPCWSTR path, LPCWSTR name, LPCWSTR extension, DWORD length, LPWSTR result, LPWSTR* filePart)
    {
        if (state.useRealSearch)
            return SearchPathW(path, name, extension, length, result, filePart);
        if (!state.executableAvailable)
        {
            SetLastError(ERROR_FILE_NOT_FOUND);
            return 0;
        }
        if (!length)
            return static_cast<DWORD>(state.executable.size() + 1);
        wcscpy_s(result, length, state.executable.c_str());
        return static_cast<DWORD>(state.executable.size());
    }

    bool Launch(const std::wstring& file, const std::wstring& arguments, wil::unique_process_information& process, const wchar_t* directory, bool showWindow, bool suspended, const std::function<bool(HANDLE)>& validateParent)
    {
        ++state.launches;
        state.childProcess = nullptr;
        state.childThread = nullptr;
        state.resumed = state.waited = state.terminated = false;
        Assert::IsNull(directory);
        Assert::IsFalse(showWindow);
        Assert::IsTrue(suspended);
        state.launchedExecutable = file;
        state.arguments = arguments;
        if (!state.shellAvailable || state.launchError)
        {
            SetLastError(state.launchError);
            return false;
        }
        wil::unique_handle parent(CreateEventW(nullptr, TRUE, TRUE, nullptr));
        if (!validateParent(parent.get()))
        {
            SetLastError(ERROR_ACCESS_DENIED);
            return false;
        }
        process.hProcess = CreateEventW(nullptr, TRUE, TRUE, nullptr);
        process.hThread = CreateEventW(nullptr, TRUE, TRUE, nullptr);
        state.childProcess = process.hProcess;
        state.childThread = process.hThread;
        return true;
    }

    DWORD WINAPI Resume(HANDLE thread)
    {
        Assert::IsTrue(thread == state.childThread);
        if (!state.resumeSucceeds)
        {
            SetLastError(ERROR_INVALID_HANDLE);
            return static_cast<DWORD>(-1);
        }
        state.resumed = true;
        return 1;
    }

    BOOL WINAPI Terminate(HANDLE process, UINT)
    {
        Assert::IsTrue(process == state.childProcess);
        state.terminated = true;
        return TRUE;
    }

    DWORD WINAPI Wait(HANDLE process, DWORD timeout)
    {
        Assert::IsTrue(process == state.childProcess && state.resumed);
        Assert::AreEqual<DWORD>(INFINITE, timeout);
        state.waited = true;
        SetLastError(ERROR_INVALID_HANDLE);
        return state.waitResult;
    }

    BOOL WINAPI ExitCode(HANDLE process, LPDWORD code)
    {
        Assert::IsTrue(process == state.childProcess && state.waited);
        *code = state.exitCode;
        SetLastError(ERROR_ACCESS_DENIED);
        return state.exitQuerySucceeds;
    }
}

#define OpenProcessToken OpenToken
#define GetTokenInformation TokenInformation
#define SearchPathW FindPowerShell
#define run_non_elevated Launch
#define ResumeThread Resume
#define TerminateProcess Terminate
#define GetExitCodeProcess ExitCode
#define WaitForSingleObject Wait
#include "..\CmdNotFoundModuleInterface\PowerShellScriptRunner.h"
#undef OpenProcessToken
#undef GetTokenInformation
#undef SearchPathW
#undef run_non_elevated
#undef ResumeThread
#undef TerminateProcess
#undef GetExitCodeProcess
#undef WaitForSingleObject

namespace CmdNotFoundUnitTests
{
    TEST_CLASS (PowerShellScriptRunnerTests)
    {
    public:
        TEST_METHOD_INITIALIZE(Initialize)
            {
                state = {};
                DWORD size = SECURITY_MAX_SID_SIZE;
                Assert::IsTrue(CreateWellKnownSid(WinWorldSid, nullptr, state.sameSid, &size) != FALSE);
                size = SECURITY_MAX_SID_SIZE;
                Assert::IsTrue(CreateWellKnownSid(WinLocalSid, nullptr, state.otherSid, &size) != FALSE);
            }

            TEST_METHOD (SharedHelperPreservesArgumentsAndExactScriptExit)
            {
                for (const bool elevated : { false, true })
                {
                    state.caller.elevated = elevated;
                    state.exitCode = elevated ? 123 : 0;
                    const std::wstring arguments = L"-NoProfile -File \"script with spaces.ps1\"";
                    Assert::AreEqual(state.exitCode, CmdNotFoundScripts::RunPowerShellScript(arguments));
                    Assert::AreEqual(state.executable, state.launchedExecutable);
                    Assert::AreEqual(arguments, state.arguments);
                    Assert::IsFalse(state.terminated);
                }
            }

            TEST_METHOD (RejectsDifferentUserElevatedUnknownAndDifferentSessionContexts)
            {
                const Context rejected[] = { { true }, { false, true }, { false, false, true }, { false, false, false, 2 }, { false, false, false, 0 } };
                for (const auto& context : rejected)
                {
                    state.parent = context;
                    Assert::AreEqual<DWORD>(ERROR_ACCESS_DENIED, CmdNotFoundScripts::RunPowerShellScript(L""));
                    Assert::IsFalse(state.resumed);
                    state.parent = {};
                    state.child = context;
                    Assert::AreEqual<DWORD>(ERROR_ACCESS_DENIED, CmdNotFoundScripts::RunPowerShellScript(L""));
                    Assert::IsTrue(state.terminated);
                    Assert::IsFalse(state.resumed);
                    state.child = {};
                    state.terminated = false;
                }
                state.caller.unknown = true;
                Assert::AreEqual<DWORD>(ERROR_ACCESS_DENIED, CmdNotFoundScripts::RunPowerShellScript(L""));
            }

            TEST_METHOD (MissingShellOrLaunchFailureDoesNotFallBack)
            {
                state.shellAvailable = false;
                Assert::AreEqual<DWORD>(ERROR_PROCESS_ABORTED, CmdNotFoundScripts::RunPowerShellScript(L""));
                Assert::AreEqual(1, state.launches);
                state.shellAvailable = true;
                state.launchError = ERROR_PRIVILEGE_NOT_HELD;
                Assert::AreEqual<DWORD>(ERROR_PRIVILEGE_NOT_HELD, CmdNotFoundScripts::RunPowerShellScript(L""));
                Assert::AreEqual(2, state.launches);
                Assert::IsFalse(state.resumed);
            }

            TEST_METHOD (MissingPowerShellDoesNotLaunch)
            {
                state.executableAvailable = false;
                Assert::AreEqual<DWORD>(ERROR_FILE_NOT_FOUND, CmdNotFoundScripts::RunPowerShellScript(L""));
                Assert::AreEqual(0, state.launches);
            }

            TEST_METHOD (ResumeWaitAndExitQueryErrorsAreNotScriptSuccess)
            {
                state.resumeSucceeds = false;
                Assert::AreEqual<DWORD>(ERROR_INVALID_HANDLE, CmdNotFoundScripts::RunPowerShellScript(L""));
                Assert::IsTrue(state.terminated);
                Assert::IsFalse(state.waited);
                state.resumeSucceeds = true;
                state.waitResult = WAIT_FAILED;
                Assert::AreEqual<DWORD>(ERROR_INVALID_HANDLE, CmdNotFoundScripts::RunPowerShellScript(L""));
                Assert::IsTrue(state.terminated);
                state.waitResult = WAIT_TIMEOUT;
                Assert::AreEqual<DWORD>(ERROR_GEN_FAILURE, CmdNotFoundScripts::RunPowerShellScript(L""));
                Assert::IsTrue(state.terminated);
                state.waitResult = WAIT_OBJECT_0;
                state.exitQuerySucceeds = false;
                Assert::AreEqual<DWORD>(ERROR_ACCESS_DENIED, CmdNotFoundScripts::RunPowerShellScript(L""));
                Assert::IsFalse(state.terminated);
            }

            TEST_METHOD (SearchPathDiscoversDisposableCustomPowerShell)
            {
                const auto directory = std::filesystem::current_path() / (L"CmdNotFound Path " + std::to_wstring(GetCurrentProcessId()) + L" " + std::to_wstring(GetTickCount64()));
                const auto executable = directory / L"pwsh.exe";
                Assert::IsTrue(CreateDirectoryW(directory.c_str(), nullptr) != FALSE);
                auto cleanup = wil::scope_exit([&] {
                    DeleteFileW(executable.c_str());
                    RemoveDirectoryW(directory.c_str());
                });
                wil::unique_handle file(CreateFileW(executable.c_str(), GENERIC_WRITE, 0, nullptr, CREATE_NEW, FILE_ATTRIBUTE_NORMAL, nullptr));
                Assert::IsTrue(file.is_valid());
                file.reset();
                const auto length = GetEnvironmentVariableW(L"PATH", nullptr, 0);
                std::wstring originalPath(length, L'\0');
                if (length)
                    originalPath.resize(GetEnvironmentVariableW(L"PATH", originalPath.data(), length));
                auto restore = wil::scope_exit([&] { SetEnvironmentVariableW(L"PATH", length ? originalPath.c_str() : nullptr); });
                Assert::IsTrue(SetEnvironmentVariableW(L"PATH", directory.c_str()) != FALSE);
                state.useRealSearch = true;
                Assert::AreEqual<DWORD>(37, CmdNotFoundScripts::RunPowerShellScript(L"-NoProfile"));
                Assert::AreEqual(executable.wstring(), state.launchedExecutable);
            }
    };
}

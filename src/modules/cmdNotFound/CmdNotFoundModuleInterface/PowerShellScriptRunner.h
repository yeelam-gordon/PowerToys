// Copyright (c) Microsoft Corporation
// The Microsoft Corporation licenses this file to you under the MIT license.
// See the LICENSE file in the project root for more information.

#pragma once

#include <Windows.h>
#include <optional>
#include <common/logger/logger.h>
#include <common/utils/elevation.h>
#include <string>

namespace CmdNotFoundScripts
{
    // Explorer and the suspended child must retain the caller's profile and session.
    inline bool IsSameUserNonElevated(HANDLE process)
    {
        wil::unique_handle callerToken;
        wil::unique_handle candidateToken;
        if (!OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, callerToken.put()) ||
            !OpenProcessToken(process, TOKEN_QUERY, candidateToken.put()))
        {
            return false;
        }

        TOKEN_ELEVATION elevation{};
        DWORD size = 0;
        DWORD callerSession = 0;
        DWORD candidateSession = 0;
        if (!GetTokenInformation(candidateToken.get(), TokenElevation, &elevation, sizeof(elevation), &size) ||
            elevation.TokenIsElevated ||
            !GetTokenInformation(callerToken.get(), TokenSessionId, &callerSession, sizeof(callerSession), &size) ||
            !GetTokenInformation(candidateToken.get(), TokenSessionId, &candidateSession, sizeof(candidateSession), &size) ||
            !callerSession || callerSession != candidateSession)
        {
            return false;
        }

        alignas(TOKEN_USER) BYTE callerUser[sizeof(TOKEN_USER) + SECURITY_MAX_SID_SIZE]{};
        alignas(TOKEN_USER) BYTE candidateUser[sizeof(TOKEN_USER) + SECURITY_MAX_SID_SIZE]{};
        if (!GetTokenInformation(callerToken.get(), TokenUser, callerUser, sizeof(callerUser), &size) ||
            !GetTokenInformation(candidateToken.get(), TokenUser, candidateUser, sizeof(candidateUser), &size))
        {
            return false;
        }

        const auto callerSid = reinterpret_cast<const TOKEN_USER*>(callerUser)->User.Sid;
        const auto candidateSid = reinterpret_cast<const TOKEN_USER*>(candidateUser)->User.Sid;
        return IsValidSid(callerSid) && IsValidSid(candidateSid) && EqualSid(callerSid, candidateSid);
    }

    inline DWORD RunPowerShellScript(const std::wstring& arguments)
    {
        const DWORD length = SearchPathW(nullptr, L"pwsh.exe", nullptr, 0, nullptr, nullptr);
        if (!length)
        {
            const auto error = GetLastError();
            Logger::error("PowerShell executable lookup failed (Win32 error {}).", error);
            return error;
        }

        std::wstring executable(length, L'\0');
        const DWORD written = SearchPathW(nullptr, L"pwsh.exe", nullptr, length, executable.data(), nullptr);
        if (!written)
        {
            const auto error = GetLastError();
            Logger::error("PowerShell executable lookup failed (Win32 error {}).", error);
            return error;
        }

        if (written >= length)
        {
            Logger::error("PowerShell executable lookup failed: path buffer is too small.");
            return ERROR_INSUFFICIENT_BUFFER;
        }

        executable.resize(written);
        wil::unique_process_information process;
        // The helper can fail without setting last-error when no desktop shell exists.
        SetLastError(ERROR_SUCCESS);
        if (!run_non_elevated(executable, arguments, process, nullptr, false, true, IsSameUserNonElevated))
        {
            const auto error = GetLastError();
            return error ? error : ERROR_PROCESS_ABORTED;
        }

        auto stopUnstarted = wil::scope_exit([&] { TerminateProcess(process.hProcess, ERROR_ACCESS_DENIED); });
        if (!IsSameUserNonElevated(process.hProcess))
        {
            Logger::error("PowerShell child identity validation failed.");
            return ERROR_ACCESS_DENIED;
        }

        if (ResumeThread(process.hThread) == static_cast<DWORD>(-1))
        {
            const auto error = GetLastError();
            Logger::error("Resuming PowerShell child failed (Win32 error {}).", error);
            return error;
        }

        stopUnstarted.release();
        const auto wait = WaitForSingleObject(process.hProcess, INFINITE);
        if (wait != WAIT_OBJECT_0)
        {
            const auto error = wait == WAIT_FAILED ? GetLastError() : ERROR_GEN_FAILURE;
            Logger::error("Waiting for PowerShell child failed (wait result {}, Win32 error {}).", wait, error);
            return error;
        }

        DWORD exitCode = 0;
        if (!GetExitCodeProcess(process.hProcess, &exitCode))
        {
            const auto error = GetLastError();
            Logger::error("Querying PowerShell child exit code failed (Win32 error {}).", error);
            return error;
        }

        if (exitCode != 0)
        {
            Logger::error("PowerShell child exited with code {}.", exitCode);
        }

        return exitCode;
    }
}

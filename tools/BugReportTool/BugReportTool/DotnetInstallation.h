// Copyright (c) Microsoft Corporation
// The Microsoft Corporation licenses this file to you under the MIT license.
// See the LICENSE file in the project root for more information.

#pragma once

#include <filesystem>
#include <optional>
#include <string>

#include <Windows.h>
#include <Shlobj.h>
#include <wil/resource.h>

template<typename Reader>
std::optional<std::string> ReadInstalledDotnetRuntimes(const std::optional<std::filesystem::path>& programFiles, bool x64OnArm64, Reader readOutput)
{
    if (!programFiles || !programFiles->is_absolute())
    {
        return std::nullopt;
    }

    auto directory = *programFiles / L"dotnet";
    if (x64OnArm64)
    {
        directory /= L"x64";
    }

    const auto executable = directory / L"dotnet.exe";
    const std::wstring command = L"\"" + executable.native() + L"\" --list-runtimes";
    return readOutput(executable, command, directory);
}

template<typename FolderQuery, typename MachineQuery, typename Reader>
std::optional<std::string> ReadInstalledDotnetRuntimes(HANDLE process, bool x64Process, FolderQuery folderQuery, MachineQuery machineQuery, Reader readOutput)
{
    wil::unique_cotaskmem_string programFiles;
    if (FAILED(folderQuery(FOLDERID_ProgramFiles, 0, nullptr, programFiles.put())))
    {
        return std::nullopt;
    }

    bool x64OnArm64 = false;
    if (x64Process)
    {
        USHORT processMachine = 0;
        USHORT nativeMachine = 0;
        if (!machineQuery(process, &processMachine, &nativeMachine))
        {
            return std::nullopt;
        }
        x64OnArm64 = nativeMachine == IMAGE_FILE_MACHINE_ARM64;
    }

    return ReadInstalledDotnetRuntimes(std::filesystem::path(programFiles.get()), x64OnArm64, readOutput);
}

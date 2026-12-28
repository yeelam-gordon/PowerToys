// Copyright (c) Microsoft Corporation
// The Microsoft Corporation licenses this file to you under the MIT license.
// See the LICENSE file in the project root for more information.

#include <CppUnitTest.h>
#include <common/utils/exec.h>
#include <cwchar>

#include "..\BugReportTool\DotnetInstallation.h"

using namespace Microsoft::VisualStudio::CppUnitTestFramework;

namespace BugReportToolUnitTests
{
    TEST_CLASS (DotnetInstallationTests)
    {
        static HRESULT ProgramFilesQuery(REFKNOWNFOLDERID folder, DWORD flags, HANDLE token, PWSTR * result)
        {
            Assert::IsTrue(IsEqualGUID(FOLDERID_ProgramFiles, folder));
            Assert::AreEqual(static_cast<DWORD>(0), flags);
            Assert::IsTrue(token == nullptr);
            constexpr wchar_t path[] = L"C:\\Program Files";
            *result = static_cast<PWSTR>(CoTaskMemAlloc(sizeof(path)));
            Assert::IsTrue(*result != nullptr);
            std::wmemcpy(*result, path, sizeof(path) / sizeof(wchar_t));
            return S_OK;
        }

    public:
        TEST_METHOD (SuccessfulLauncherReturnIsPreserved)
        {
            STARTUPINFOW startup{ sizeof(startup) };
            PROCESS_INFORMATION process{};
            std::wstring command = L"\"C:\\Program Files\\dotnet\\dotnet.exe\" --list-runtimes";
            const auto result = exec_detail::launch_process(L"C:\\Program Files\\dotnet\\dotnet.exe", command, L"C:\\Program Files\\dotnet", &startup, &process, [&](LPCWSTR, LPWSTR arguments, LPSECURITY_ATTRIBUTES, LPSECURITY_ATTRIBUTES, BOOL, DWORD, LPVOID, LPCWSTR, LPSTARTUPINFOW, LPPROCESS_INFORMATION) {
                Assert::IsTrue(arguments == command.data());
                return TRUE;
            });
            Assert::IsTrue(result != FALSE);
        }

        TEST_METHOD (FailedOsDiscoveryDoesNotLaunch)
        {
            int calls = 0;
            auto reader = [&](const std::filesystem::path&, const std::wstring&, const std::filesystem::path&) {
                ++calls;
                return std::optional<std::string>("unexpected");
            };
            auto machineQuery = [](HANDLE, USHORT*, USHORT*) { return FALSE; };
            auto folderFailure = [](REFKNOWNFOLDERID, DWORD, HANDLE, PWSTR*) { return E_FAIL; };
            Assert::IsFalse(ReadInstalledDotnetRuntimes(nullptr, true, folderFailure, machineQuery, reader).has_value());
            Assert::IsFalse(ReadInstalledDotnetRuntimes(nullptr, true, ProgramFilesQuery, machineQuery, reader).has_value());
            Assert::AreEqual(0, calls);
        }

        TEST_METHOD (OsMachineQuerySelectsInstalledHost)
        {
            for (USHORT nativeMachine : { static_cast<USHORT>(IMAGE_FILE_MACHINE_AMD64), static_cast<USHORT>(IMAGE_FILE_MACHINE_ARM64) })
            {
                int queries = 0;
                auto machineQuery = [&](HANDLE process, USHORT* processMachine, USHORT* native) {
                    Assert::IsTrue(process == nullptr);
                    *processMachine = IMAGE_FILE_MACHINE_AMD64;
                    *native = nativeMachine;
                    ++queries;
                    return TRUE;
                };
                const auto output = ReadInstalledDotnetRuntimes(nullptr, true, ProgramFilesQuery, machineQuery, [&](const std::filesystem::path& executable, const std::wstring&, const std::filesystem::path&) {
                    const auto expected = nativeMachine == IMAGE_FILE_MACHINE_ARM64 ? L"C:\\Program Files\\dotnet\\x64\\dotnet.exe" : L"C:\\Program Files\\dotnet\\dotnet.exe";
                    Assert::AreEqual(expected, executable.c_str());
                    return std::optional<std::string>("information");
                });
                Assert::IsTrue(output.has_value());
                Assert::AreEqual(1, queries);
            }
        }

        TEST_METHOD (NativeArm64DoesNotQueryEmulatedArchitecture)
        {
            int queries = 0;
            auto machineQuery = [&](HANDLE, USHORT*, USHORT*) {
                ++queries;
                return FALSE;
            };
            const auto output = ReadInstalledDotnetRuntimes(nullptr, false, ProgramFilesQuery, machineQuery, [](const std::filesystem::path& executable, const std::wstring&, const std::filesystem::path&) {
                Assert::AreEqual(L"C:\\Program Files\\dotnet\\dotnet.exe", executable.c_str());
                return std::optional<std::string>("information");
            });
            Assert::IsTrue(output.has_value());
            Assert::AreEqual(0, queries);
        }

        TEST_METHOD (ExplicitProcessParametersReachLauncher)
        {
            STARTUPINFOW startup{ sizeof(startup) };
            PROCESS_INFORMATION process{};
            std::wstring command = L"\"C:\\Program Files\\dotnet\\dotnet.exe\" --list-runtimes";
            int calls = 0;
            const auto result = exec_detail::launch_process(L"C:\\Program Files\\dotnet\\dotnet.exe", command, L"C:\\Program Files\\dotnet", &startup, &process, [&](LPCWSTR application, LPWSTR arguments, LPSECURITY_ATTRIBUTES processAttributes, LPSECURITY_ATTRIBUTES threadAttributes, BOOL inheritHandles, DWORD flags, LPVOID environment, LPCWSTR directory, LPSTARTUPINFOW receivedStartup, LPPROCESS_INFORMATION receivedProcess) {
                Assert::AreEqual(L"C:\\Program Files\\dotnet\\dotnet.exe", application);
                Assert::AreEqual(command.c_str(), arguments);
                Assert::AreEqual(L"C:\\Program Files\\dotnet", directory);
                Assert::IsTrue(processAttributes == nullptr && threadAttributes == nullptr && environment == nullptr);
                Assert::IsTrue(inheritHandles != FALSE);
                Assert::AreEqual(static_cast<DWORD>(NORMAL_PRIORITY_CLASS | CREATE_NEW_CONSOLE), flags);
                Assert::IsTrue(receivedStartup == &startup && receivedProcess == &process);
                ++calls;
                return FALSE;
            });
            Assert::AreEqual(1, calls);
            Assert::IsFalse(result != FALSE);
        }

        TEST_METHOD (UsesExplicitInstalledHostAndDirectory)
        {
            int calls = 0;
            const auto output = ReadInstalledDotnetRuntimes(std::filesystem::path(L"C:\\Program Files"), false, [&](const std::filesystem::path& executable, const std::wstring& command, const std::filesystem::path& directory) {
                Assert::AreEqual(L"C:\\Program Files\\dotnet\\dotnet.exe", executable.c_str());
                Assert::AreEqual(L"\"C:\\Program Files\\dotnet\\dotnet.exe\" --list-runtimes", command.c_str());
                Assert::AreEqual(L"C:\\Program Files\\dotnet", directory.c_str());
                ++calls;
                return std::optional<std::string>("runtime information");
            });
            Assert::AreEqual(1, calls);
            Assert::IsTrue(output.has_value());
            Assert::AreEqual(std::string("runtime information"), *output);
        }

        TEST_METHOD (UsesX64HostOnArm64)
        {
            const auto output = ReadInstalledDotnetRuntimes(std::filesystem::path(L"C:\\Program Files"), true, [](const std::filesystem::path& executable, const std::wstring& command, const std::filesystem::path& directory) {
                Assert::AreEqual(L"C:\\Program Files\\dotnet\\x64\\dotnet.exe", executable.c_str());
                Assert::AreEqual(L"\"C:\\Program Files\\dotnet\\x64\\dotnet.exe\" --list-runtimes", command.c_str());
                Assert::AreEqual(L"C:\\Program Files\\dotnet\\x64", directory.c_str());
                return std::optional<std::string>("x64 runtime information");
            });
            Assert::IsTrue(output.has_value());
        }

        TEST_METHOD (UnresolvedInstallationDoesNotLaunch)
        {
            int calls = 0;
            auto reader = [&](const std::filesystem::path&, const std::wstring&, const std::filesystem::path&) {
                ++calls;
                return std::optional<std::string>("unexpected");
            };
            Assert::IsFalse(ReadInstalledDotnetRuntimes(std::nullopt, false, reader).has_value());
            Assert::IsFalse(ReadInstalledDotnetRuntimes(std::filesystem::path(L"relative"), false, reader).has_value());
            Assert::AreEqual(0, calls);
        }

        TEST_METHOD (UnavailableHostDoesNotTryAnotherLocation)
        {
            int calls = 0;
            const auto output = ReadInstalledDotnetRuntimes(std::filesystem::path(L"C:\\Program Files"), false, [&](const std::filesystem::path&, const std::wstring&, const std::filesystem::path&) {
                ++calls;
                return std::optional<std::string>{};
            });
            Assert::IsFalse(output.has_value());
            Assert::AreEqual(1, calls);
        }
    };
}

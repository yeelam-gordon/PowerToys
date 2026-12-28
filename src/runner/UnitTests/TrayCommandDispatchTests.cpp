// Copyright (c) Microsoft Corporation
// The Microsoft Corporation licenses this file to you under the MIT license.
// See the LICENSE file in the project root for more information.

#include "pch.h"
#include "CppUnitTest.h"

#include "../tray_command_dispatch.h"

using namespace Microsoft::VisualStudio::CppUnitTestFramework;

namespace RunnerUnitTests
{
    TEST_CLASS (TrayCommandDispatchTests)
    {
        static constexpr UINT reportCommand = 7;

    public:
        TEST_METHOD (ReportSelectionDispatchesOnce)
        {
            int calls = 0;
            dispatch_tray_command(nullptr, reportCommand, 0, TrayCommandSource::MenuSelection, reportCommand, [&](HWND window, WPARAM command, LPARAM parameter) {
                Assert::IsTrue(window == nullptr);
                Assert::AreEqual(static_cast<WPARAM>(reportCommand), command);
                Assert::AreEqual(static_cast<LPARAM>(0), parameter);
                ++calls;
            });
            Assert::AreEqual(1, calls);
        }

        TEST_METHOD (WindowReportCommandsDoNotDispatch)
        {
            int calls = 0;
            auto handler = [&](HWND, WPARAM, LPARAM) { ++calls; };
            dispatch_tray_command(nullptr, reportCommand, 0, TrayCommandSource::WindowMessage, reportCommand, handler);
            dispatch_tray_command(nullptr, MAKEWPARAM(reportCommand, 1), 42, TrayCommandSource::WindowMessage, reportCommand, handler);
            Assert::AreEqual(0, calls);
        }

        TEST_METHOD (CancelledMenuDoesNotDispatch)
        {
            int calls = 0;
            dispatch_tray_command(nullptr, 0, 0, TrayCommandSource::MenuSelection, reportCommand, [&](HWND, WPARAM, LPARAM) { ++calls; });
            Assert::AreEqual(0, calls);
        }

        TEST_METHOD (OtherCommandsPreserveParameters)
        {
            int calls = 0;
            const WPARAM command = MAKEWPARAM(reportCommand + 1, 2);
            for (auto source : { TrayCommandSource::MenuSelection, TrayCommandSource::WindowMessage })
            {
                dispatch_tray_command(nullptr, command, 42, source, reportCommand, [&](HWND window, WPARAM receivedCommand, LPARAM parameter) {
                    Assert::IsTrue(window == nullptr);
                    Assert::AreEqual(command, receivedCommand);
                    Assert::AreEqual(static_cast<LPARAM>(42), parameter);
                    ++calls;
                });
            }
            Assert::AreEqual(2, calls);
        }
    };
}

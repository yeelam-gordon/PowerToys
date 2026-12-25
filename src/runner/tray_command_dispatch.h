// Copyright (c) Microsoft Corporation
// The Microsoft Corporation licenses this file to you under the MIT license.
// See the LICENSE file in the project root for more information.

#pragma once

#include <Windows.h>

enum class TrayCommandSource
{
    MenuSelection,
    WindowMessage,
};

template<typename Handler>
void dispatch_tray_command(HWND window, WPARAM command, LPARAM parameter, TrayCommandSource source, UINT reportCommand, Handler handler)
{
    if (source == TrayCommandSource::WindowMessage && LOWORD(command) == reportCommand)
    {
        return;
    }

    if (source == TrayCommandSource::MenuSelection && command == 0)
    {
        return;
    }

    handler(window, command, parameter);
}

// Copyright (c) Microsoft Corporation
// The Microsoft Corporation licenses this file to you under the MIT license.
// See the LICENSE file in the project root for more information.

namespace Microsoft.CmdPal.UI.Helpers.MarkdownImageProviders;

internal static class MarkdownSourcePolicy
{
    public static bool AllowsLocalImages(string? providerId) =>
        !string.IsNullOrEmpty(providerId) && !string.Equals(providerId, "WinGet", StringComparison.Ordinal);
}

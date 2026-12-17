// Copyright (c) Microsoft Corporation
// The Microsoft Corporation licenses this file to you under the MIT license.
// See the LICENSE file in the project root for more information.

namespace Microsoft.CmdPal.UI.Helpers.MarkdownImageProviders;

internal static class LocalImageUriValidator
{
    public static bool TryGetAllowedLocalUri(string? url, out Uri? uri, out string? localPath)
    {
        uri = null;
        localPath = null;

        if (string.IsNullOrWhiteSpace(url) || !Uri.TryCreate(url, UriKind.Absolute, out var parsedUri))
        {
            return false;
        }

        if (parsedUri.Scheme.Equals("ms-appx", StringComparison.OrdinalIgnoreCase) ||
            parsedUri.Scheme.Equals("ms-appdata", StringComparison.OrdinalIgnoreCase))
        {
            uri = parsedUri;
            return true;
        }

        if (!parsedUri.Scheme.Equals(Uri.UriSchemeFile, StringComparison.OrdinalIgnoreCase))
        {
            return false;
        }

        if (parsedUri.IsUnc || !string.IsNullOrEmpty(parsedUri.Host))
        {
            return false;
        }

        var candidatePath = parsedUri.LocalPath;
        if (string.IsNullOrWhiteSpace(candidatePath) ||
            candidatePath.Contains('\0', StringComparison.Ordinal) ||
            !IsLocalDrivePath(candidatePath))
        {
            return false;
        }

        uri = parsedUri;
        localPath = candidatePath;
        return true;
    }

    private static bool IsLocalDrivePath(string path)
    {
        // Reject UNC paths (\\server\share), device namespaces (\\.\, \\?\), and drive-relative paths (C:foo).
        return path.Length >= 3 &&
            char.IsAsciiLetter(path[0]) &&
            path[1] == ':' &&
            (path[2] == '\\' || path[2] == '/') &&
            Path.IsPathFullyQualified(path);
    }
}

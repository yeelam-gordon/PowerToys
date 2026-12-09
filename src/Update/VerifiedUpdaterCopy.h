// Copyright (c) Microsoft Corporation
// The Microsoft Corporation licenses this file to you under the MIT license.
// See the LICENSE file in the project root for more information.

#pragma once

#include <Windows.h>
#include <algorithm>
#include <array>
#include <filesystem>
#include <memory>
#include <optional>
#include <string>

namespace updating
{
    // Keeps a byte-for-byte match of the source updater open; does not check Authenticode trust.
    class VerifiedUpdaterCopy
    {
        struct CloseFile
        {
            void operator()(HANDLE file) const noexcept { CloseHandle(file); }
        };
        using FileHandle = std::unique_ptr<void, CloseFile>;

        static FileHandle OpenForVerification(const std::filesystem::path& path, DWORD flags = 0)
        {
            const HANDLE file = CreateFileW(path.c_str(), GENERIC_READ, FILE_SHARE_READ, nullptr, OPEN_EXISTING,
                                            FILE_FLAG_SEQUENTIAL_SCAN | flags, nullptr);
            return FileHandle{ file == INVALID_HANDLE_VALUE ? nullptr : file };
        }

    public:
        static std::optional<VerifiedUpdaterCopy> Create(const std::filesystem::path& sourcePath,
                                                         const std::filesystem::path& directory,
                                                         const std::wstring& filename)
        {
            const auto source = OpenForVerification(sourcePath);
            VerifiedUpdaterCopy copy;
            copy.m_path = directory / filename;
            if (!source || !CopyFileW(sourcePath.c_str(), copy.m_path.c_str(), TRUE))
            {
                return std::nullopt;
            }

            copy.m_file = OpenForVerification(copy.m_path, FILE_FLAG_OPEN_REPARSE_POINT);
            FILE_ATTRIBUTE_TAG_INFO attributes{};
            if (!copy.m_file ||
                !GetFileInformationByHandleEx(copy.m_file.get(), FileAttributeTagInfo, &attributes, sizeof(attributes)) ||
                (attributes.FileAttributes & (FILE_ATTRIBUTE_DIRECTORY | FILE_ATTRIBUTE_REPARSE_POINT)) ||
                !ContentsMatch(source.get(), copy.m_file.get()))
            {
                return std::nullopt;
            }

            return copy;
        }

        const std::filesystem::path& Path() const noexcept { return m_path; }

    private:
        static bool ContentsMatch(HANDLE source, HANDLE copy)
        {
            constexpr size_t bufferSize = 16 * 1024;
            std::array<char, bufferSize> sourceBytes;
            std::array<char, bufferSize> copyBytes;
            for (;;)
            {
                DWORD sourceRead = 0;
                DWORD copyRead = 0;
                if (!ReadFile(source, sourceBytes.data(), static_cast<DWORD>(sourceBytes.size()), &sourceRead, nullptr) ||
                    !ReadFile(copy, copyBytes.data(), static_cast<DWORD>(copyBytes.size()), &copyRead, nullptr) ||
                    sourceRead != copyRead ||
                    !std::equal(sourceBytes.begin(), sourceBytes.begin() + sourceRead, copyBytes.begin()))
                {
                    return false;
                }
                if (sourceRead == 0)
                {
                    return true;
                }
            }
        }

        std::filesystem::path m_path;
        FileHandle m_file;
    };
}

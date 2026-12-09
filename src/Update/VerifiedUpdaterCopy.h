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
#include <string_view>
#include <utility>
#include <vector>

namespace updating
{
    class VerifiedUpdaterCopy
    {
        struct CloseFile
        {
            void operator()(HANDLE file) const noexcept { CloseHandle(file); }
        };
        using FileHandle = std::unique_ptr<void, CloseFile>;

        static FileHandle Open(const std::filesystem::path& path, DWORD access, DWORD share, DWORD flags)
        {
            const HANDLE file = CreateFileW(path.c_str(), access, share, nullptr, OPEN_EXISTING, flags, nullptr);
            return FileHandle{ file == INVALID_HANDLE_VALUE ? nullptr : file };
        }

    public:
        static std::optional<VerifiedUpdaterCopy> Create(const std::filesystem::path& sourcePath,
                                                         const std::filesystem::path& directory,
                                                         const std::wstring& filename)
        {
            const auto source = Open(sourcePath, GENERIC_READ, FILE_SHARE_READ, FILE_FLAG_SEQUENTIAL_SCAN);
            const auto tempDirectory = Open(directory, FILE_READ_ATTRIBUTES, FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
                                            FILE_FLAG_BACKUP_SEMANTICS);
            if (!source || !tempDirectory)
            {
                return std::nullopt;
            }

            const DWORD flags = FILE_NAME_NORMALIZED | VOLUME_NAME_DOS;
            const DWORD size = GetFinalPathNameByHandleW(tempDirectory.get(), nullptr, 0, flags);
            if (size == 0)
            {
                return std::nullopt;
            }

            std::wstring canonicalDirectory(size, L'\0');
            const DWORD length = GetFinalPathNameByHandleW(tempDirectory.get(), canonicalDirectory.data(), size, flags);
            if (length == 0 || length >= size)
            {
                return std::nullopt;
            }
            canonicalDirectory.resize(length);

            VerifiedUpdaterCopy copy;
            // Use the resolved local path, not the original alias. Hold each directory
            // without write/delete sharing so the launch path cannot be redirected.
            constexpr std::wstring_view pathPrefix = LR"(\\?\)";
            constexpr size_t rootLength = 7;
            if (canonicalDirectory.size() < rootLength || !canonicalDirectory.starts_with(pathPrefix) ||
                canonicalDirectory[5] != L':' || canonicalDirectory[6] != L'\\')
            {
                return std::nullopt;
            }

            auto parent = std::filesystem::path(canonicalDirectory.substr(0, rootLength));
            const auto relative = std::filesystem::path(canonicalDirectory.substr(rootLength));
            for (const auto& component : relative)
            {
                if (component.empty())
                {
                    continue;
                }

                parent /= component;
                auto heldDirectory = Open(parent, FILE_LIST_DIRECTORY, FILE_SHARE_READ,
                                          FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT);
                FILE_ATTRIBUTE_TAG_INFO attributes{};
                if (!heldDirectory ||
                    !GetFileInformationByHandleEx(heldDirectory.get(), FileAttributeTagInfo, &attributes, sizeof(attributes)) ||
                    (attributes.FileAttributes & (FILE_ATTRIBUTE_DIRECTORY | FILE_ATTRIBUTE_REPARSE_POINT)) != FILE_ATTRIBUTE_DIRECTORY)
                {
                    return std::nullopt;
                }
                copy.m_directories.push_back(std::move(heldDirectory));
            }

            copy.m_path = parent / filename;
            if (!CopyFileW(sourcePath.c_str(), copy.m_path.c_str(), TRUE))
            {
                return std::nullopt;
            }

            copy.m_file = Open(copy.m_path, GENERIC_READ, FILE_SHARE_READ, FILE_FLAG_OPEN_REPARSE_POINT | FILE_FLAG_SEQUENTIAL_SCAN);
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
        std::vector<FileHandle> m_directories;
        FileHandle m_file;
    };
}

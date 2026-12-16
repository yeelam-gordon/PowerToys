// Copyright (c) Microsoft Corporation
// The Microsoft Corporation licenses this file to you under the MIT license.
// See the LICENSE file in the project root for more information.

using System.Globalization;
using System.IO;
using System.IO.Compression;
using System.Linq;
using System.Text;
using System.Threading;
using System.Threading.Tasks;
using Microsoft.VisualStudio.TestTools.UnitTesting;
using Peek.Common.Models;
using Peek.FilePreviewer.Previewers.Archives;

namespace Peek.FilePreviewer.UnitTests
{
    [TestClass]
    public class ArchiveEntryNameEncodingTests
    {
        [TestMethod]
        [DataRow("Résumé_été", "café.txt", "caf\uFFFD.txt")]
        [DataRow("Größe_Maßnahmen", "Straße.txt", "Stra\uFFFDe.txt")]
        public async Task LoadPreviewAsync_LateWindows1252Entry_ShouldPreserveUtf8Names(string prefix, string lastName, string expectedLastName)
        {
            Encoding.RegisterProvider(CodePagesEncodingProvider.Instance);
            var path = Path.Combine(Path.GetTempPath(), Path.GetRandomFileName() + ".zip");
            var expected = Enumerable.Range(1, 64).Select(i => prefix + "_" + i.ToString("D2", CultureInfo.InvariantCulture) + ".txt").ToArray();
            try
            {
                // Latin-1 preserves the raw name bytes without setting the ZIP UTF-8 flag.
                using (var zip = ZipFile.Open(path, ZipArchiveMode.Create, Encoding.Latin1))
                {
                    foreach (var name in expected)
                    {
                        zip.CreateEntry(Encoding.Latin1.GetString(Encoding.UTF8.GetBytes(name)));
                    }

                    zip.CreateEntry(lastName);
                }

                using var previewer = new ArchivePreviewer(new FileItem(path, Path.GetFileName(path)));
                await previewer.LoadPreviewAsync(CancellationToken.None);
                CollectionAssert.AreEquivalent(expected.Append(expectedLastName).ToArray(), previewer.Tree.Select(item => item.Name).ToArray());
            }
            finally
            {
                File.Delete(path);
            }
        }
    }
}

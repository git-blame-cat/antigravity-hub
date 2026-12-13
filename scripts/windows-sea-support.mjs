import { readFile, writeFile } from 'node:fs/promises';

// Node 26 --build-sea 的 InjectIntoPE 不会剥离原 Authenticode，
// 需在注入前清除 PE 证书表与末尾签名，避免重建 .rsrc 后证书表偏移错位。
export async function stripWindowsAuthenticode(filePath) {
  let image = await readFile(filePath);
  if (image.length < 512 || image.toString('ascii', 0, 2) !== 'MZ') {
    throw new Error('The selected Node executable is not a valid Windows PE image.');
  }

  const peOffset = image.readUInt32LE(0x3c);
  if (peOffset + 24 > image.length || image.toString('ascii', peOffset, peOffset + 4) !== 'PE\0\0') {
    throw new Error('The selected Node executable has an invalid PE header.');
  }

  const optionalHeaderOffset = peOffset + 24;
  const optionalHeaderMagic = image.readUInt16LE(optionalHeaderOffset);
  const isPe32Plus = optionalHeaderMagic === 0x20b;
  if (!isPe32Plus && optionalHeaderMagic !== 0x10b) {
    throw new Error('The selected Node executable has an unsupported PE optional header.');
  }

  const numberOfDataDirectoriesOffset = optionalHeaderOffset + (isPe32Plus ? 108 : 92);
  const dataDirectoryOffset = optionalHeaderOffset + (isPe32Plus ? 112 : 96);
  if (
    numberOfDataDirectoriesOffset + 4 > image.length ||
    image.readUInt32LE(numberOfDataDirectoriesOffset) < 5 ||
    dataDirectoryOffset + 40 > image.length
  ) {
    throw new Error('The selected Node executable has an incomplete PE data directory.');
  }

  const securityDirectoryOffset = dataDirectoryOffset + 4 * 8;
  const certificateOffset = image.readUInt32LE(securityDirectoryOffset);
  const certificateSize = image.readUInt32LE(securityDirectoryOffset + 4);
  image.writeUInt32LE(0, securityDirectoryOffset);
  image.writeUInt32LE(0, securityDirectoryOffset + 4);

  if (certificateOffset !== 0 || certificateSize !== 0) {
    const certificateEnd = certificateOffset + certificateSize;
    if (certificateOffset === 0 || certificateSize === 0 || certificateEnd !== image.length) {
      throw new Error('The Node Authenticode certificate table is not a removable end-of-file overlay.');
    }
    image = image.subarray(0, certificateOffset);
  }

  await writeFile(filePath, image);
}

// 将 Windows SEA 可执行文件子系统由 CUI(3) 改为 GUI(2)，避免启动时闪现控制台黑窗。
export async function patchWindowsGuiSubsystem(filePath) {
  const image = Buffer.from(await readFile(filePath));
  const peOffset = image.readUInt32LE(0x3c);
  if (image.toString('ascii', peOffset, peOffset + 4) !== 'PE\0\0') {
    throw new Error('生成的 Windows 文件不是有效 PE 可执行文件');
  }
  const optionalHeaderOffset = peOffset + 24;
  const magic = image.readUInt16LE(optionalHeaderOffset);
  if (magic !== 0x10b && magic !== 0x20b) {
    throw new Error(`不支持的 PE Optional Header: 0x${magic.toString(16)}`);
  }
  image.writeUInt16LE(2, optionalHeaderOffset + 68);
  await writeFile(filePath, image);
}

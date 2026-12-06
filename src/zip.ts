// A minimal zip writer (deflate, Unix modes) for the lambda-microvm build context; Node has no zip in its standard library.
import { crc32, deflateRawSync } from "node:zlib";

export interface ZipEntry {
	/** Relative path with `/` separators. */
	path: string;
	data: Buffer;
	/** Unix permission bits, e.g. 0o644. */
	mode: number;
}

/** The whole archive in memory: build contexts are small. */
export function zip(entries: ZipEntry[]): Buffer {
	const locals: Buffer[] = [];
	const centrals: Buffer[] = [];
	let offset = 0;
	for (const { path, data, mode } of entries) {
		const name = Buffer.from(path, "utf8");
		const compressed = deflateRawSync(data);
		const crc = crc32(data);
		const local = Buffer.alloc(30);
		local.writeUInt32LE(0x04034b50, 0);
		local.writeUInt16LE(20, 4); // version needed
		local.writeUInt16LE(0x0800, 6); // UTF-8 names
		local.writeUInt16LE(8, 8); // deflate
		local.writeUInt32LE(0x00210000, 10); // 1980-01-01 00:00, so equal inputs give equal archives
		local.writeUInt32LE(crc, 14);
		local.writeUInt32LE(compressed.length, 18);
		local.writeUInt32LE(data.length, 22);
		local.writeUInt16LE(name.length, 26);
		locals.push(local, name, compressed);

		const central = Buffer.alloc(46);
		central.writeUInt32LE(0x02014b50, 0);
		central.writeUInt16LE((3 << 8) | 20, 4); // made by Unix, so the external attributes hold the mode
		local.copy(central, 6, 4, 30);
		central.writeUInt32LE(((0o100000 | mode) << 16) >>> 0, 38);
		central.writeUInt32LE(offset, 42);
		centrals.push(central, name);
		offset += local.length + name.length + compressed.length;
	}
	const directory = Buffer.concat(centrals);
	const end = Buffer.alloc(22);
	end.writeUInt32LE(0x06054b50, 0);
	end.writeUInt16LE(entries.length, 8);
	end.writeUInt16LE(entries.length, 10);
	end.writeUInt32LE(directory.length, 12);
	end.writeUInt32LE(offset, 16);
	return Buffer.concat([...locals, directory, end]);
}

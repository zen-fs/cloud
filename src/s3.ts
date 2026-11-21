// SPDX-License-Identifier: LGPL-3.0-or-later
import type { S3 } from '@aws-sdk/client-s3';
import type { ResponseMetadata } from '@aws-sdk/types';
import type { Backend, FileSystem, InodeLike } from '@zenfs/core';
import { _inode_fields, InMemory, Inode, normalizePath } from '@zenfs/core';
import { S_IFDIR, S_IFMT, S_IFREG } from '@zenfs/core/constants';
import { withErrno, type Exception } from 'kerium';
import { CloudFS, inoFrom, narrowIno, type CloudFSOptions } from './cloudfs.js';

/** User-defined object metadata, whose keys S3 stores in lowercase */
export interface Metadata extends Record<string, string> {}

/** Converts metadata to store with an object, leaving out the size since it is the object's content length */
function stringifyStats(stats: Partial<InodeLike>): Metadata {
	const data: Metadata = {};
	for (const prop of _inode_fields) {
		if (prop != 'size' && prop in stats) data[prop.toLowerCase()] = String(stats[prop]);
	}
	return data;
}

function parseStats(metadata: Metadata): Inode {
	const data: Partial<InodeLike> = {};
	for (const prop of _inode_fields) {
		if (prop == 'ino') continue;
		const value = metadata[prop.toLowerCase()];
		if (value !== undefined) data[prop] = +value;
	}
	return new Inode(data);
}

/**
 * @internal @hidden
 */
type _S3Error = Error & { name?: string; $metadata?: ResponseMetadata };

function statusOf(error: unknown): number | undefined {
	return (error as _S3Error | undefined)?.$metadata?.httpStatusCode;
}

function convertError(error: _S3Error): Exception {
	switch (statusOf(error)) {
		case 403:
			return withErrno('EACCES', error.message);
		case 404:
			return withErrno('ENOENT', error.message);
		default:
			return withErrno('EREMOTEIO', error.message);
	}
}

/** Where the next unused inode number is stored, after the prefix. The empty segment means no path maps to it. */
const counterKey = '/.zenfs-ino';

/**
 * The end of the inode numbers the counter can hand out
 * @todo [core v3.0] switch to 2n ** 64n
 */
const inoLimit = 2n ** 32n;

/** The inode number stored in an object's metadata, or 0 if there is none */
function storedIno(metadata: Metadata): bigint {
	return /^\d+$/.test(metadata.ino ?? '') ? BigInt(metadata.ino) : 0n;
}

/** How many inode numbers are reserved from the counter at once */
const reservedIDs = 256n;

/** How many times reserving inode numbers is attempted when other clients change the counter at the same time */
const maxReserveAttempts = 16;

function checkStatus(metadata: ResponseMetadata, ...expected: number[]) {
	if (expected.some(code => code == metadata.httpStatusCode)) return;
}

export class S3FileSystem extends CloudFS<_S3Error> {
	protected prefix: string;

	declare _sync?: FileSystem;

	/** The next inode number to use, and the end of those reserved */
	private inos = { next: 0n, end: 0n };
	private reserving?: Promise<void>;

	// @todo [breaking] switch this to take `protected options` and set fields
	public constructor(
		protected client: S3,
		protected bucketName: string,
		prefix: string = '',
		cacheTTL?: number,
		protected readonly randomInos: boolean = false
	) {
		super(0x61777333, 'nfs-s3', cacheTTL, convertError);
		const normalized = normalizePath('/' + prefix).slice(1);
		this.prefix = normalized ? normalized + '/' : '';
		this._sync = InMemory.create({ label: 's3:' + bucketName });
	}

	public async ready() {
		await super.ready();
		await this.stat('/').catch(async (error: Exception) => {
			if (error.code != 'ENOENT') return;
			await this.mkdir('/', { mode: 0o777, uid: 0, gid: 0 });
		});
	}

	/** The key of the object for `path` */
	protected key(path: string): string {
		return this.prefix + path.slice(1);
	}

	/** Allocates an inode number from the counter, or a random one with `randomInos` */
	protected async allocIno(): Promise<bigint> {
		if (this.randomInos) return crypto.getRandomValues(new BigUint64Array(1))[0];

		while (this.inos.next >= this.inos.end) {
			this.reserving ??= this.reserveInos().finally(() => (this.reserving = undefined));
			await this.reserving;
		}

		return this.inos.next++;
	}

	/** Reserves inode numbers by advancing the counter, which conditional writes keep consistent between clients */
	private async reserveInos(): Promise<void> {
		const Key = this.prefix + counterKey;

		for (let attempt = 0; attempt < maxReserveAttempts; attempt++) {
			let start = 1n;
			let etag: string | undefined;
			try {
				const { Body, ETag } = await this.client.getObject({ Bucket: this.bucketName, Key });
				const text = (await Body?.transformToString()) ?? '';
				if (!/^\d+$/.test(text)) throw withErrno('EIO', 'Invalid inode counter');
				start = BigInt(text);
				etag = ETag;
			} catch (error) {
				if (statusOf(error) != 404) throw error;
			}

			if (start < 1n) throw withErrno('EIO', 'Invalid inode counter');
			const end = start + reservedIDs;
			if (end > inoLimit) throw withErrno('ENOSPC', 'No inode numbers left');

			try {
				await this.client.putObject({
					Bucket: this.bucketName,
					Key,
					Body: String(end),
					...(etag ? { IfMatch: etag } : { IfNoneMatch: '*' }),
				});
			} catch (error) {
				const status = statusOf(error);
				if (status == 409 || status == 412) continue;
				throw error;
			}

			this.inos = { next: start, end };
			return;
		}

		throw withErrno('EBUSY', 'The inode counter kept changing while reserving inode numbers');
	}

	/** Lists every key that starts with `prefix` */
	private async keysWithPrefix(prefix: string): Promise<string[]> {
		const keys: string[] = [];
		let token: string | undefined;
		do {
			const response = await this.client.listObjectsV2({
				Bucket: this.bucketName,
				Prefix: prefix,
				ContinuationToken: token,
			});
			for (const { Key } of response.Contents ?? []) keys.push(Key!);
			token = response.NextContinuationToken;
		} while (token);
		return keys;
	}

	public async _stat(path: string): Promise<Inode> {
		const key = this.key(path);

		try {
			const {
				Metadata = {},
				ContentLength,
				LastModified,
			} = await this.client.headObject({
				Bucket: this.bucketName,
				Key: key,
			});

			const inode = parseStats(Metadata);
			inode.ino = narrowIno(storedIno(Metadata) || inoFrom(key));
			inode.size = ContentLength ?? 0;
			if (!(inode.mode & S_IFMT)) inode.mode = (inode.mode & 0o7777 || 0o644) | S_IFREG;
			if (!('mtimems' in Metadata) && LastModified) inode.mtimeMs = LastModified.getTime();

			return inode;
		} catch (error) {
			if (statusOf(error) != 404) throw error;

			const { KeyCount } = await this.client.listObjectsV2({
				Bucket: this.bucketName,
				Prefix: key + '/',
				MaxKeys: 1,
			});
			if (!KeyCount) throw error;

			return new Inode({ ino: narrowIno(inoFrom(key)), mode: S_IFDIR | 0o755 });
		}
	}

	public async readdir(path: string): Promise<string[]> {
		const prefix = path == '/' ? this.prefix : this.key(path) + '/';
		const names = new Set<string>();

		try {
			let token: string | undefined;
			do {
				const response = await this.client.listObjectsV2({
					Bucket: this.bucketName,
					Prefix: prefix,
					Delimiter: '/',
					ContinuationToken: token,
				});

				for (const { Prefix } of response.CommonPrefixes ?? []) names.add(Prefix!.slice(prefix.length, -1));
				for (const { Key } of response.Contents ?? []) names.add(Key!.slice(prefix.length));

				token = response.NextContinuationToken;
			} while (token);

			if (!names.size && path != '/' && !((await this._stat(path)).mode & S_IFDIR)) throw withErrno('ENOTDIR');
		} catch (error) {
			throw error instanceof Error && 'errno' in error ? error : convertError(error as _S3Error);
		}

		names.delete('');
		return [...names];
	}

	protected async _delete(path: string): Promise<void> {
		if (path == '/') throw withErrno('EPERM');

		const { $metadata: $md } = await this.client.deleteObject({ Bucket: this.bucketName, Key: this.key(path) });

		checkStatus($md, 204);
	}

	public async _move(from: string, to: string): Promise<void> {
		const source = this.key(from);
		const target = this.key(to);

		const keys =
			(await this._stat(from)).mode & S_IFDIR
				? (await this.keysWithPrefix(source)).filter(key => key == source || key.startsWith(source + '/'))
				: [source];

		for (const key of keys) {
			await this.client.copyObject({
				Bucket: this.bucketName,
				CopySource: [this.bucketName, ...key.split('/')].map(encodeURIComponent).join('/'),
				Key: target + key.slice(source.length),
			});
		}

		for (const key of keys) await this.client.deleteObject({ Bucket: this.bucketName, Key: key });
	}

	protected async _create(path: string, inode: Inode): Promise<void> {
		// The root directory should always exist
		if (path === '/') throw withErrno('EEXIST');

		inode.ino = narrowIno(await this.allocIno());

		const { $metadata: $md } = await this.client.putObject({
			Bucket: this.bucketName,
			Key: this.key(path),
			Body: new Uint8Array(),
			ContentLength: 0,
			Metadata: stringifyStats(inode),
		});

		checkStatus($md, 200, 201);
	}

	protected async _read(path: string): Promise<Uint8Array> {
		const { $metadata: $md, Body } = await this.client.getObject({ Bucket: this.bucketName, Key: this.key(path) });

		checkStatus($md, 200);

		const data = await Body?.transformToByteArray();

		if (!data) throw withErrno('ENODATA');

		return data;
	}

	protected async _touch(path: string, inode: Partial<InodeLike>): Promise<void> {
		const data = await this._read(path);

		const metadata = stringifyStats(inode);
		if (!+(metadata.ino ?? 0)) metadata.ino = (await this._stat(path)).ino.toString();

		const { $metadata: $md } = await this.client.putObject({
			Bucket: this.bucketName,
			Key: this.key(path),
			Body: data,
			ContentLength: data.byteLength,
			Metadata: metadata,
		});

		checkStatus($md, 200);
	}

	protected async _write(path: string, data: Uint8Array): Promise<void> {
		const inode = await this.stat(path);

		const { $metadata: $md } = await this.client.putObject({
			Bucket: this.bucketName,
			Key: this.key(path),
			Body: data,
			ContentLength: data.byteLength,
			ContentType: 'application/octet-stream',
			Metadata: stringifyStats(inode),
		});

		checkStatus($md, 200);
	}
}

export interface S3Options extends CloudFSOptions {
	bucketName: string;
	client: S3;
	prefix?: string;
	/**
	 * Use random inode numbers instead of a counter stored in the bucket.
	 * The counter relies on conditional writes, which some S3-compatible services do not support.
	 */
	randomInos?: boolean;
}

const _S3Bucket = {
	name: 'S3',
	options: {
		bucketName: { type: 'string', required: true },
		client: { type: 'object', required: true },
		prefix: { type: 'string', required: false },
		cacheTTL: { type: 'number', required: false },
		randomInos: { type: 'boolean', required: false },
	},
	isAvailable(): boolean {
		return true;
	},
	create(opt: S3Options): S3FileSystem {
		return new S3FileSystem(opt.client, opt.bucketName, opt.prefix, opt.cacheTTL, opt.randomInos);
	},
} as const satisfies Backend<S3FileSystem, S3Options>;
type _S3Bucket = typeof _S3Bucket;
export interface S3Bucket extends _S3Bucket {}
export const S3Bucket: S3Bucket = _S3Bucket;

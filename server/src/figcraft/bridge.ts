import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { buildBlankFigcraftArchive } from './blank.js';

const execFileAsync = promisify(execFile);

export type FigcraftAccess = 'edit' | 'comment' | 'view';

export interface AddedFileResult {
  figcraftFileId: string;
}

export interface CreatedLinkResult {
  linkId: string;
  joinUrl: string;
  wsUrl: string;
}

export interface FigcraftBridge {
  addBlankFile(name: string): Promise<AddedFileResult>;
  addArchiveFile(name: string, bytes: Uint8Array): Promise<AddedFileResult>;
  removeFile(figcraftFileId: string): Promise<void>;
  createLink(params: {
    figcraftFileId: string;
    access: FigcraftAccess;
    label: string;
    expiresIso: string;
  }): Promise<CreatedLinkResult>;
  revokeLink(figcraftFileId: string, linkId: string): Promise<void>;
}

export function parseAddedFileOutput(stdout: string): AddedFileResult {
  const match = stdout.match(/^Added file ([a-f0-9]+)\b/m);
  if (!match) {
    throw new Error(`Unexpected figcraft-server files add output: ${stdout.slice(0, 300)}`);
  }
  return { figcraftFileId: match[1] };
}

export function parseCreatedLinkOutput(stdout: string, wsPublicUrl: string): CreatedLinkResult {
  const idMatch = stdout.match(/^New (?:edit|comment|view) link ([a-f0-9]+) for file ([a-f0-9]+):/m);
  const joinMatch = stdout.match(/^\s+(figcraft:\/\/join\?\S+)/m);

  if (!idMatch || !joinMatch) {
    throw new Error(`Unexpected figcraft-server links create output: ${stdout.slice(0, 300)}`);
  }

  const rawJoin = joinMatch[1];
  const parsed = new URL(rawJoin);
  const file = parsed.searchParams.get('file') || idMatch[2];
  const token = parsed.searchParams.get('token');
  if (!token) {
    throw new Error('figcraft-server link output did not include a token');
  }

  const normalizedJoin = `figcraft://join?server=${encodeURIComponent(wsPublicUrl)}&file=${encodeURIComponent(file)}&token=${encodeURIComponent(token)}`;
  const normalizedWs = `${wsPublicUrl}?file=${encodeURIComponent(file)}&token=${encodeURIComponent(token)}`;

  return {
    linkId: idMatch[1],
    joinUrl: normalizedJoin,
    wsUrl: normalizedWs,
  };
}

export class CliFigcraftBridge implements FigcraftBridge {
  constructor(
    private readonly binPath: string,
    private readonly dataDir: string,
    private readonly wsPublicUrl: string
  ) {}

  private async runCli(args: string[]): Promise<string> {
    const fullArgs = ['--data', this.dataDir, '--public-url', this.wsPublicUrl, ...args];
    const { stdout } = await execFileAsync(this.binPath, fullArgs, {
      timeout: 30_000,
      maxBuffer: 10 * 1024 * 1024,
    });
    return stdout;
  }

  async addBlankFile(name: string): Promise<AddedFileResult> {
    const bytes = buildBlankFigcraftArchive(name);
    return this.addArchiveFile(name, bytes);
  }

  async addArchiveFile(name: string, bytes: Uint8Array): Promise<AddedFileResult> {
    const tmpFile = path.join(os.tmpdir(), `figcraft-hub-${crypto.randomUUID()}.figcraft`);
    await fs.writeFile(tmpFile, bytes);
    try {
      const stdout = await this.runCli(['files', 'add', tmpFile, '--name', name]);
      return parseAddedFileOutput(stdout);
    } finally {
      try {
        await fs.unlink(tmpFile);
      } catch (err) {
        process.stderr.write(`[figcraft-bridge] failed to clean temp file ${tmpFile}: ${String(err)}\n`);
      }
    }
  }

  async removeFile(figcraftFileId: string): Promise<void> {
    await this.runCli(['files', 'remove', figcraftFileId]);
  }

  async createLink(params: {
    figcraftFileId: string;
    access: FigcraftAccess;
    label: string;
    expiresIso: string;
  }): Promise<CreatedLinkResult> {
    const stdout = await this.runCli([
      'links',
      'create',
      params.figcraftFileId,
      '--access',
      params.access,
      '--label',
      params.label.slice(0, 60),
      '--expires',
      params.expiresIso,
    ]);
    return parseCreatedLinkOutput(stdout, this.wsPublicUrl);
  }

  async revokeLink(figcraftFileId: string, linkId: string): Promise<void> {
    await this.runCli(['links', 'revoke', figcraftFileId, linkId]);
  }
}

export class MemoryFigcraftBridge implements FigcraftBridge {
  public readonly files = new Map<string, { name: string; bytes: Uint8Array }>();
  public readonly links = new Map<string, { fileId: string; access: FigcraftAccess; label: string; revoked: boolean }>();

  constructor(private readonly wsPublicUrl = 'wss://figcraft.local/ws/') {}

  async addBlankFile(name: string): Promise<AddedFileResult> {
    return this.addArchiveFile(name, buildBlankFigcraftArchive(name));
  }

  async addArchiveFile(name: string, bytes: Uint8Array): Promise<AddedFileResult> {
    const figcraftFileId = crypto.randomBytes(8).toString('hex');
    this.files.set(figcraftFileId, { name, bytes });
    return { figcraftFileId };
  }

  async removeFile(figcraftFileId: string): Promise<void> {
    this.files.delete(figcraftFileId);
  }

  async createLink(params: {
    figcraftFileId: string;
    access: FigcraftAccess;
    label: string;
    expiresIso: string;
  }): Promise<CreatedLinkResult> {
    if (!this.files.has(params.figcraftFileId)) {
      throw new Error(`File ${params.figcraftFileId} not found`);
    }
    const linkId = crypto.randomBytes(8).toString('hex');
    const token = crypto.randomBytes(16).toString('base64url');
    this.links.set(linkId, {
      fileId: params.figcraftFileId,
      access: params.access,
      label: params.label,
      revoked: false,
    });
    const joinUrl = `figcraft://join?server=${encodeURIComponent(this.wsPublicUrl)}&file=${encodeURIComponent(params.figcraftFileId)}&token=${encodeURIComponent(token)}`;
    const wsUrl = `${this.wsPublicUrl}?file=${encodeURIComponent(params.figcraftFileId)}&token=${encodeURIComponent(token)}`;
    return { linkId, joinUrl, wsUrl };
  }

  async revokeLink(_figcraftFileId: string, linkId: string): Promise<void> {
    const entry = this.links.get(linkId);
    if (entry) entry.revoked = true;
  }
}

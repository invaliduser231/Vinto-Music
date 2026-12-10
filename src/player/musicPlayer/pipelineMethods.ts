import { spawn } from 'node:child_process';
import type { SpawnOptions } from 'node:child_process';
import playdl from 'play-dl';
import { LiveAudioProcessor, isLiveFilterPresetSupported } from '../LiveAudioProcessor.ts';
import { SpectrumAnalyzer } from '../audio/SpectrumAnalyzer.ts';
import { ValidationError } from '../../core/errors.ts';
import { FILTER_PRESETS, HTTP_STREAM_USER_AGENT } from './constants.ts';
import type { MusicPlayer } from '../MusicPlayer.ts';
import { readField } from '../../utils/unknownData.ts';

const MAX_LIVE_VOLUME_COMPENSATION_PERCENT = 400;
const LIVE_RECONNECT_DELAY_MAX_SEC = 10;
const LIVE_READ_TIMEOUT_US = 15_000_000;
const LIVE_STDERR_TAIL_CHARS = 2_000;
import { isRetryableYtDlpProxyError, isRetryableYtDlpStartupError } from './errorUtils.ts';
import {
  clamp,
  isYouTubeUrl,
  pickThumbnailUrlFromItem,
  pickTrackArtistFromMetadata,
} from './trackUtils.ts';
import type { PipelineProcess } from '../../types/domain.ts';

type ProcessEventListener = (...args: unknown[]) => void;

export interface ProcessEventEmitterLike {
  on?: (event: string, listener: ProcessEventListener) => unknown;
  off?: (event: string, listener: ProcessEventListener) => unknown;
  once?: (event: string, listener: ProcessEventListener) => unknown;
}

export interface ProcessOutputStreamLike extends ProcessEventEmitterLike {
  setEncoding?: (encoding: BufferEncoding) => unknown;
}

export interface ProcessOutputSource extends ProcessEventEmitterLike {
  kill?: (signal?: NodeJS.Signals | number) => unknown;
  stdout?: ProcessOutputStreamLike | null;
  stderr?: ProcessOutputStreamLike | null;
}

export type SpawnedProcess = PipelineProcess & ProcessEventEmitterLike & {
  stdin?: (NonNullable<PipelineProcess['stdin']> & NodeJS.WritableStream) | null;
};

export interface ProcessOutput {
  code: number;
  stdout: string;
  stderr: string;
}

export interface HttpPipelineOptions {
  isLive?: boolean;
  proxyUrl?: string | null;
}

export interface LiveVolumeCompensation {
  required: number;
  reachable: boolean;
}

export interface LiveAudioProcessorState {
  volumePercent: number;
  filterPreset: string;
  eqPreset: string;
  tempoRatio: number;
  pitchSemitones: number;
  normalize: boolean;
}

export interface YtDlpSearchResult {
  title: string;
  url: string;
  duration: unknown;
  thumbnailUrl: string | null;
  artist: string | null;
}

export interface HttpAudioProbeResult {
  durationSec: number | null;
  title: string | null;
  artist: string | null;
  stationName: string | null;
  hasAudio: boolean;
}

export interface InitialPlaybackChunkTrack {
  seekStartSec?: unknown;
  source?: unknown;
  url?: unknown;
  startupRetryCount?: unknown;
}

export interface PipelineMethodMembers {
  _lastSpectrumFrameAtMs?: number;
  _spectrumFrameCount?: number;
  _spectrumMaxGapMs?: number;
  _lastSpectrumLeadLogAtMs?: number;
  _spectrumBaselineSec?: number | null;
  _getYtDlpClientStrategies(): Array<boolean | string>;
  _resolveYtDlpClientArg(includeClientArg: boolean | string | null | undefined): string | null;
  _withYtDlpProxyArgs(args: string[], proxyUrl?: string | null): string[];
  _ffmpegHttpArgs(inputUrl: string, seekSec?: number, options?: HttpPipelineOptions): string[];
  _startPlayDlPipeline(url: string, seekSec?: number): Promise<void>;
  _startHttpUrlPipeline(url: string, seekSec?: number, options?: HttpPipelineOptions): Promise<void>;
  _startYouTubePipeline(url: string, seekSec?: number): Promise<void>;
  _startYtDlpPipeline(url: string, seekSec?: number, options?: { proxyOnly?: boolean }): Promise<void>;
  _startYtDlpSeekPipeline(
    url: string,
    seekSec?: number,
    formatSelector?: string | null,
    includeClientArg?: boolean | string | null
  ): Promise<void>;
  _startYtDlpPipelineWithFormat(
    url: string,
    seekSec?: number,
    formatSelector?: string | null,
    includeClientArg?: boolean | string | null,
    proxyUrl?: string | null
  ): Promise<void>;
  _ffmpegArgs(seekSec?: number, options?: { realtimeInput?: boolean }): string[];
  _buildTranscodeFilterChain(): string;
  isLiveFilterPresetSupported(name?: string): boolean;
  _liveVolumeCompensation(): LiveVolumeCompensation;
  _getLiveAudioProcessorState(): LiveAudioProcessorState;
  _createLiveAudioProcessor(): LiveAudioProcessor;
  _createPlaybackOutputStream(): SpectrumAnalyzer;
  _reportSpectrumLead(analyzer: { analyzedSamples?: number }): void;
  setSpectrumEnabled(enabled: unknown): boolean;
  _shouldUseLiveAudioProcessor(): boolean;
  _applyAudioEffectsLive(): boolean;
  _canDelegateVolumeToStream(): boolean;
  _syncLiveAudioProcessor(): boolean;
  _enableLiveAudioProcessorDuringPlayback(): boolean;
  _spawnYtDlp(
    url: string,
    formatSelector?: string | null,
    includeClientArg?: boolean | string | null,
    proxyUrl?: string | null
  ): Promise<SpawnedProcess>;
  _isYtDlpVerboseEnabled(): boolean;
  _trackYtDlpFormatSelection(stderrChunk: unknown): void;
  _searchWithYtDlp(query: string, limit?: number): Promise<YtDlpSearchResult[]>;
  _runYtDlpCommand(args: string[], timeoutMs?: number): Promise<ProcessOutput>;
  _runYtDlpCommandWithProxyFallback(
    args: string[],
    timeoutMs?: number,
    options?: { context?: string | null }
  ): Promise<ProcessOutput>;
  _probeHttpAudioTrack(url: string, timeoutMs?: number): Promise<HttpAudioProbeResult | null>;
  _resolveYtDlpStreamUrl(
    url: string,
    formatSelector?: string | null,
    includeClientArg?: boolean | string | null,
    options?: { proxyUrl?: string | null }
  ): Promise<string | null>;
  _collectProcessOutput(proc: ProcessOutputSource, timeoutMs?: number): Promise<ProcessOutput>;
  _awaitProcessOutput(proc: ProcessOutputSource, timeoutMs?: number): Promise<void>;
  _awaitYtDlpStartupGrace(proc: ProcessOutputSource, timeoutMs?: number): Promise<void>;
  _awaitInitialPlaybackChunk(
    stream: ProcessEventEmitterLike | null | undefined,
    proc: ProcessEventEmitterLike | null | undefined,
    timeoutMs?: number
  ): Promise<void>;
  _getInitialPlaybackChunkTimeoutMs(
    track: InitialPlaybackChunkTrack | null | undefined,
    options?: { hint?: string | null }
  ): number;
  _spawnProcess(cmd: string, args: string[], options: SpawnOptions): Promise<SpawnedProcess>;
}

function isErrnoException(err: unknown): err is NodeJS.ErrnoException {
  return Boolean(err && typeof err === 'object' && 'code' in err);
}

function isPythonModuleCommand(cmd: string): boolean {
  const normalized = String(cmd ?? '').trim().toLowerCase();
  return normalized === 'py' || normalized === 'python' || normalized === 'python3';
}

export const pipelineMethods: PipelineMethodMembers & ThisType<MusicPlayer> = {
  _getYtDlpClientStrategies() {
    const configured = String(this.ytdlpYoutubeClient ?? '').trim();
    if (!configured) return [false];

    const tokens = configured
      .split(',')
      .map((token: string) => token.trim())
      .filter(Boolean);

    const strategies: Array<boolean | string> = [configured];
    for (const token of tokens) {
      if (!strategies.includes(token)) {
        strategies.push(token);
      }
    }
    strategies.push(false);
    return strategies;
  },

  _resolveYtDlpClientArg(includeClientArg: boolean | string | null | undefined) {
    if (typeof includeClientArg === 'string') {
      return includeClientArg.trim() || null;
    }
    if (includeClientArg === true) {
      return String(this.ytdlpYoutubeClient ?? '').trim() || null;
    }
    return null;
  },

  _withYtDlpProxyArgs(args: string[], proxyUrl?: string | null) {
    const proxy = String(proxyUrl ?? '').trim();
    if (!proxy) return [...args];
    return ['--proxy', proxy, ...args];
  },

  _ffmpegHttpArgs(inputUrl: string, seekSec = 0, options: HttpPipelineOptions = {}) {
    const filterChain = this._buildTranscodeFilterChain();
    const seek = Math.max(0, Number.parseInt(String(seekSec), 10) || 0);
    const isLive = options?.isLive === true;
    const proxyUrl = String(options?.proxyUrl ?? '').trim();
    const args = [
      ...(isLive ? ['-re'] : []),
      '-nostdin',
      '-user_agent', HTTP_STREAM_USER_AGENT,
    ];

    if (proxyUrl) {
      args.push('-http_proxy', proxyUrl);
    }

    if (isLive) {
      args.push(
        '-headers', 'Icy-MetaData:1\r\n',
        '-nostats',
        '-reconnect', '1',
        '-reconnect_streamed', '1',
        '-reconnect_on_network_error', '1',
        '-reconnect_delay_max', String(LIVE_RECONNECT_DELAY_MAX_SEC),
        '-rw_timeout', String(LIVE_READ_TIMEOUT_US),
      );
    }

    if (seek > 0) {
      args.push('-ss', String(seek));
    }

    args.push(
      '-i', inputUrl,
      '-ac', '2',
      '-ar', '48000',
      ...(filterChain ? ['-af', filterChain] : []),
      '-f', 's16le',
      '-acodec', 'pcm_s16le',
      'pipe:1',
    );

    return args;
  },

  async _startPlayDlPipeline(url: string, seekSec = 0) {
    const options = { quality: 2 };
    if (seekSec > 0 && isYouTubeUrl(url)) {
      Object.assign(options, { seek: seekSec });
    }

    const stream = await playdl.stream(url, options);
    this.sourceStream = stream.stream;

    const ffmpeg = await this._spawnProcess(this.ffmpegBin, this._ffmpegArgs(), {
      stdio: ['pipe', 'pipe', 'ignore'],
    });
    this.ffmpeg = ffmpeg;

    const sourceStream = this.sourceStream;
    this._bindPipelineErrorHandler(sourceStream, 'source.stream');
    this._bindPipelineErrorHandler(ffmpeg.stdin, 'ffmpeg.stdin');
    this._bindPipelineErrorHandler(ffmpeg.stdout, 'ffmpeg.stdout');

    if (!sourceStream?.on || !sourceStream.pipe) {
      throw new Error('play-dl source stream was released before the pipeline was connected.');
    }

    const onSourceStreamError = () => {
      this.ffmpeg?.kill?.('SIGKILL');
    };
    sourceStream.on('error', onSourceStreamError);
    this.pipelineErrorHandlers.push(() => {
      this.sourceStream?.off?.('error', onSourceStreamError);
    });

    sourceStream.pipe(ffmpeg.stdin);
  },

  async _startHttpUrlPipeline(url: string, seekSec = 0, options: HttpPipelineOptions = {}) {
    const ffmpeg = await this._spawnProcess(this.ffmpegBin, this._ffmpegHttpArgs(url, seekSec, options), {
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    this.ffmpeg = ffmpeg;

    this._bindPipelineErrorHandler(ffmpeg.stdout, 'ffmpeg.stdout');
    this._bindPipelineErrorHandler(ffmpeg.stderr, 'ffmpeg.stderr');

    this.liveStreamStderrTail = null;
    if (options?.isLive === true) {
      ffmpeg.stderr?.on?.('data', (chunk: unknown) => {
        this.liveStreamStderrTail = `${this.liveStreamStderrTail ?? ''}${String(chunk ?? '')}`.slice(-LIVE_STDERR_TAIL_CHARS);
      });
    }
  },

  async _startYouTubePipeline(url: string, seekSec = 0) {
    if (!this.enableYtPlayback) {
      throw new ValidationError('YouTube playback is currently disabled by bot configuration.');
    }

    try {
      await this._startYtDlpPipeline(url, seekSec);
      return;
    } catch (err) {
      this.logger?.warn?.('yt-dlp YouTube startup failed, falling back to play-dl pipeline', {
        url,
        seekSec,
        error: err instanceof Error ? err.message : String(err),
      });
    }

    await this._startPlayDlPipeline(url, seekSec);
  },

  async _startYtDlpPipeline(
    url: string,
    seekSec = 0,
    options: { proxyOnly?: boolean } = {}
  ) {
    const attempts: Array<{
      format: string | null;
      includeClientArg: boolean | string | null;
      proxyUrl: string | null;
    }> = [];
    const strategies = this._getYtDlpClientStrategies();
    const formats = ['bestaudio/best', null];

    const appendAttempts = (proxyUrl: string | null) => {
      for (const format of formats) {
        for (const includeClientArg of strategies) {
          attempts.push({ format, includeClientArg, proxyUrl });
        }
      }
    };

    if (!options.proxyOnly) {
      appendAttempts(null);
    }
    if (this.ytdlpProxyUrl) {
      appendAttempts(this.ytdlpProxyUrl);
    }

    let lastErr: unknown = null;

    for (const attempt of attempts) {
      try {
        await this._startYtDlpPipelineWithFormat(url, seekSec, attempt.format, attempt.includeClientArg, attempt.proxyUrl);
        return;
      } catch (err: unknown) {
        this._cleanupProcesses();
        lastErr = err;
        const retryable = isRetryableYtDlpStartupError(err) || isRetryableYtDlpProxyError(err);
        if (!retryable) {
          throw err;
        }

        this.logger?.warn?.('yt-dlp startup strategy failed, retrying with next strategy', {
          format: attempt.format ?? '(default)',
          includeClientArg: attempt.includeClientArg,
          proxyEnabled: Boolean(attempt.proxyUrl),
          seekSec,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }

    throw lastErr ?? new Error('yt-dlp format selection failed');
  },

  async _startYtDlpSeekPipeline(
    url: string,
    seekSec = 0,
    formatSelector: string | null = 'bestaudio/best',
    includeClientArg: boolean | string | null = true
  ) {
    this._lastYtDlpDiagnostics = {
      formatSelector: formatSelector ?? null,
      includeClientArg: Boolean(includeClientArg),
      selectedFormats: formatSelector ?? null,
      selectedItag: null,
      updatedAt: new Date().toISOString(),
    };

    const streamUrl = await this._resolveYtDlpStreamUrl(url, formatSelector, includeClientArg);
    if (!streamUrl) {
      throw new Error('yt-dlp returned no direct media URL for seek playback.');
    }

    const ffmpegArgs = this._ffmpegHttpArgs(streamUrl, seekSec);
    this._lastFfmpegArgs = [...ffmpegArgs];
    const ffmpeg = await this._spawnProcess(this.ffmpegBin, ffmpegArgs, {
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    this.ffmpeg = ffmpeg;

    this._bindPipelineErrorHandler(ffmpeg.stdout, 'ffmpeg.stdout');
  },

  async _startYtDlpPipelineWithFormat(
    url: string,
    seekSec = 0,
    formatSelector: string | null = 'bestaudio/best',
    includeClientArg: boolean | string | null = true,
    proxyUrl: string | null = null
  ) {
    this._lastYtDlpDiagnostics = {
      formatSelector: formatSelector ?? null,
      includeClientArg: Boolean(includeClientArg),
      proxyEnabled: Boolean(proxyUrl),
      selectedFormats: null,
      selectedItag: null,
      updatedAt: new Date().toISOString(),
    };

    const sourceProc = await this._spawnYtDlp(url, formatSelector, includeClientArg, proxyUrl);
    this.sourceProc = sourceProc;
    sourceProc.stderr?.setEncoding?.('utf8');

    let stderr = '';
    let stderrBuffer = '';
    const ytdlpVerboseEnabled = this._isYtDlpVerboseEnabled();
    const onStderr = (chunk: unknown) => {
      const text = String(chunk ?? '');
      stderr = `${stderr}${text}`.slice(-4096);
      this._trackYtDlpFormatSelection(text);

      if (!ytdlpVerboseEnabled) return;
      stderrBuffer = `${stderrBuffer}${text}`;
      const lines = stderrBuffer.split(/\r?\n/);
      stderrBuffer = lines.pop() ?? '';
      for (const line of lines) {
        const trimmed = line.trim();
        if (trimmed) {
          this.logger?.info?.('yt-dlp verbose', { line: trimmed });
        }
      }
    };
    sourceProc.stderr?.on?.('data', onStderr);
    sourceProc.once?.('close', (code: unknown, signal: unknown) => {
      const normalizedCode = typeof code === 'number' && Number.isFinite(code) ? code : null;
      const normalizedSignal = signal ? String(signal) : null;
      const stderrTail = stderr.trim().split(/\r?\n/).map((line) => line.trim()).filter(Boolean).slice(-4).join(' | ') || null;
      this.activeSourceProcessCloseInfo = {
        code: normalizedCode,
        signal: normalizedSignal,
        atMs: Date.now(),
        stderrTail,
        url,
      };
      this.sourceProc?.stderr?.off?.('data', onStderr);
    });

    const ffmpegArgs = this._ffmpegArgs(seekSec);
    this._lastFfmpegArgs = [...ffmpegArgs];
    const ffmpeg = await this._spawnProcess(this.ffmpegBin, ffmpegArgs, {
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    this.ffmpeg = ffmpeg;

    const activeSourceProc = this.sourceProc;
    if (!activeSourceProc) {
      throw new Error('yt-dlp process was released before the pipeline was connected.');
    }

    this._bindPipelineErrorHandler(activeSourceProc.stdout, 'sourceProc.stdout');
    this._bindPipelineErrorHandler(activeSourceProc.stderr, 'sourceProc.stderr');
    this._bindPipelineErrorHandler(ffmpeg.stdin, 'ffmpeg.stdin');
    this._bindPipelineErrorHandler(ffmpeg.stdout, 'ffmpeg.stdout');
    this._bindPipelineErrorHandler(ffmpeg.stderr, 'ffmpeg.stderr');

    const sourceStdout = activeSourceProc.stdout;
    if (!sourceStdout?.pipe || !activeSourceProc.once) {
      throw new Error('yt-dlp process has no readable output stream.');
    }
    sourceStdout.pipe(ffmpeg.stdin);
    activeSourceProc.once('close', () => {
      this.ffmpeg?.stdin?.end?.();
    });

    try {
      if (seekSec > 0) {
        const waitTimeoutMs = Math.min(45_000, 10_000 + (Math.max(0, Number.parseInt(String(seekSec), 10) || 0) * 50));
        await this._awaitProcessOutput(activeSourceProc, waitTimeoutMs);
      } else {
        await this._awaitYtDlpStartupGrace(activeSourceProc, 750);
      }
    } catch (err: unknown) {
      if (stderr.trim()) {
        throw new Error(stderr.trim().split('\n').slice(-2).join(' | '));
      }
      throw err;
    } finally {
      if (ytdlpVerboseEnabled) {
        const trailing = stderrBuffer.trim();
        if (trailing) {
          this.logger?.info?.('yt-dlp verbose', { line: trailing });
        }
      }
    }
  },

  _ffmpegArgs(seekSec = 0, options: { realtimeInput?: boolean } = {}) {
    const filterChain = this._buildTranscodeFilterChain();
    const seek = Math.max(0, Number.parseInt(String(seekSec), 10) || 0);
    const realtimeInput = options?.realtimeInput === true;
    const args = [
      ...(realtimeInput ? ['-re'] : []),
      '-thread_queue_size', '4096',
      '-i', 'pipe:0',
    ];

    if (seek > 0) {
      args.push('-ss', String(seek));
    }

    args.push(
      '-ac', '2',
      '-ar', '48000',
      ...(filterChain ? ['-af', filterChain] : []),
      '-f', 's16le',
      '-acodec', 'pcm_s16le',
      'pipe:1',
    );

    return args;
  },

  _buildTranscodeFilterChain() {
    const filters: string[] = [];
    const presetFilters = FILTER_PRESETS[this.filterPreset] ?? FILTER_PRESETS.off ?? [];
    if (!isLiveFilterPresetSupported(this.filterPreset)) {
      filters.push(...presetFilters);
    }
    return filters.join(',');
  },

  isLiveFilterPresetSupported(name?: string) {
    return isLiveFilterPresetSupported(name ?? this.filterPreset);
  },

  _liveVolumeCompensation() {
    const target = clamp(this.volumePercent, this.minVolumePercent, this.maxVolumePercent);
    const applied = Number.parseInt(String(this.streamAppliedVolumePercent ?? 100), 10) || 100;
    const required = applied === 100 ? target : Math.round((target / applied) * 100);
    return {
      required,
      reachable: required <= MAX_LIVE_VOLUME_COMPENSATION_PERCENT,
    };
  },

  _getLiveAudioProcessorState() {
    const { required } = this._liveVolumeCompensation();
    return {
      volumePercent: clamp(required, 0, MAX_LIVE_VOLUME_COMPENSATION_PERCENT),
      filterPreset: this.isLiveFilterPresetSupported(this.filterPreset) ? this.filterPreset : 'off',
      eqPreset: this.eqPreset,
      tempoRatio: Number(this.tempoRatio) || 1,
      pitchSemitones: Number(this.pitchSemitones) || 0,
      normalize: this.normalizeEnabled === true,
    };
  },

  _createLiveAudioProcessor() {
    return new LiveAudioProcessor(this._getLiveAudioProcessorState());
  },

  _createPlaybackOutputStream() {
    const output = new SpectrumAnalyzer();
    output.enabled = this.spectrumEnabled === true;
    output.onFrame = (bands: Uint8Array) => {
      this._reportSpectrumLead(output);
      this.emit('spectrum', bands);
    };
    this._bindPipelineErrorHandler(output, 'playbackOutputStream');
    this.playbackOutputStream = output;
    return output;
  },

  _reportSpectrumLead(analyzer: { analyzedSamples?: number }) {
    const now = Date.now();
    const sinceLast = now - (this._lastSpectrumFrameAtMs ?? now);
    this._lastSpectrumFrameAtMs = now;
    this._spectrumFrameCount = (this._spectrumFrameCount ?? 0) + 1;
    this._spectrumMaxGapMs = Math.max(this._spectrumMaxGapMs ?? 0, sinceLast);
    if (now - (this._lastSpectrumLeadLogAtMs ?? 0) < 5_000) return;
    const windowMs = now - (this._lastSpectrumLeadLogAtMs ?? now);
    const framesPerSec = windowMs > 0
      ? Math.round((this._spectrumFrameCount / windowMs) * 1000 * 10) / 10
      : 0;
    const maxGapMs = Math.round(this._spectrumMaxGapMs ?? 0);
    this._spectrumFrameCount = 0;
    this._spectrumMaxGapMs = 0;
    this._lastSpectrumLeadLogAtMs = now;
    const analyzedSec = Number(analyzer?.analyzedSamples ?? 0) / 48_000;
    const playbackSec = typeof this.getProgressSeconds === 'function' ? this.getProgressSeconds() : 0;
    if (this._spectrumBaselineSec == null) {
      this._spectrumBaselineSec = playbackSec - analyzedSec;
      return;
    }
    const leadMs = Math.round((analyzedSec + this._spectrumBaselineSec - playbackSec) * 1000);
    this.logger?.debug?.('Spectrum analyzer lead', { leadMs, framesPerSec, maxGapMs });
  },

  setSpectrumEnabled(enabled: unknown) {
    const next = Boolean(enabled);
    this.spectrumEnabled = next;
    const stream = this.playbackOutputStream;
    if (stream) {
      if (next && !stream.enabled) {
        stream.reset();
        this._spectrumBaselineSec = null;
        this._lastSpectrumLeadLogAtMs = 0;
      }
      stream.enabled = next;
    }
    return next;
  },

  _shouldUseLiveAudioProcessor() {
    const state = this._getLiveAudioProcessorState();
    return (
      state.volumePercent !== 100
      || state.filterPreset !== 'off'
      || state.eqPreset !== 'flat'
      || state.tempoRatio !== 1
      || state.pitchSemitones !== 0
      || state.normalize
    );
  },

  _applyAudioEffectsLive() {
    const hadLiveProcessor = Boolean(this.liveAudioProcessor);
    this._syncLiveAudioProcessor();
    if (!this.playing) return false;

    if (!this._liveVolumeCompensation().reachable) {
      this.logger?.debug?.('Restarting the stream to reach the requested volume', {
        volumePercent: this.volumePercent,
        streamAppliedVolumePercent: this.streamAppliedVolumePercent,
      });
      return this.refreshCurrentTrackProcessing();
    }

    if (hadLiveProcessor || !this._shouldUseLiveAudioProcessor()) return false;
    if (this._enableLiveAudioProcessorDuringPlayback()) return false;
    return this.refreshCurrentTrackProcessing();
  },

  _canDelegateVolumeToStream() {
    const filterPreset = this.isLiveFilterPresetSupported(this.filterPreset) ? this.filterPreset : 'off';
    return filterPreset === 'off' && this.eqPreset === 'flat';
  },

  _syncLiveAudioProcessor() {
    if (!this.liveAudioProcessor) return false;
    try {
      this.liveAudioProcessor.updateSettings(this._getLiveAudioProcessorState());
      return true;
    } catch (err) {
      this.logger?.warn?.('Failed to sync live audio processor state', {
        error: err instanceof Error ? err.message : String(err),
      });
      return false;
    }
  },

  _enableLiveAudioProcessorDuringPlayback() {
    if (this.liveAudioProcessor) {
      return this._syncLiveAudioProcessor();
    }

    const playbackSource = this.playbackSourceStream ?? this.ffmpeg?.stdout;
    const playbackOutput = this.playbackOutputStream;
    if (!playbackSource?.pipe || !playbackSource?.unpipe || !playbackOutput?.pipe) {
      return false;
    }

    const processor = this._createLiveAudioProcessor();
    this._bindPipelineErrorHandler(processor, 'liveAudioProcessor');

    try {
      playbackSource.unpipe(playbackOutput);
      playbackSource.pipe(processor);
      processor.pipe(playbackOutput);
      this.liveAudioProcessor = processor;
      return true;
    } catch (err) {
      try {
        playbackSource.unpipe?.(processor);
      } catch {}
      try {
        processor.unpipe?.(playbackOutput);
      } catch {}
      try {
        processor.destroy?.();
      } catch {}
      this.liveAudioProcessor = null;
      this.logger?.warn?.('Failed to enable live audio processor during playback', {
        error: err instanceof Error ? err.message : String(err),
      });
      return false;
    }
  },

  async _spawnYtDlp(
    url: string,
    formatSelector: string | null = 'bestaudio/best',
    includeClientArg: boolean | string | null = true,
    proxyUrl: string | null = null
  ) {
    const ytdlpVerboseEnabled = this._isYtDlpVerboseEnabled();
    const commonArgs = [
      '--ignore-config',
      '--no-playlist',
      '--no-warnings',
      '--no-progress',
      '--extractor-retries', '3',
      '--fragment-retries', '3',
      '--retry-sleep', 'fragment:1:3',
    ];
    if (!ytdlpVerboseEnabled) {
      commonArgs.push('--quiet');
    }

    if (formatSelector) {
      commonArgs.push('-f', formatSelector);
    }

    const clientArg = this._resolveYtDlpClientArg(includeClientArg);
    if (clientArg) {
      commonArgs.push('--extractor-args', `youtube:player_client=${clientArg}`);
    }
    const activeCookiesFile = this._getActiveYtDlpCookiesFile?.() ?? null;
    if (activeCookiesFile) {
      commonArgs.push('--cookies', activeCookiesFile);
    }
    if (this.ytdlpCookiesFromBrowser) {
      commonArgs.push('--cookies-from-browser', this.ytdlpCookiesFromBrowser);
    }
    if (this.ytdlpExtraArgs.length) {
      commonArgs.push(...this.ytdlpExtraArgs);
    }

    const effectiveArgs = this._withYtDlpProxyArgs(commonArgs, proxyUrl);
    effectiveArgs.push('-o', '-', url);
    const candidates: Array<[string, string[]]> = [];

    if (this.ytdlpBin) {
      candidates.push([this.ytdlpBin, effectiveArgs]);
    }

    candidates.push(
      ['yt-dlp', effectiveArgs],
      ['yt_dlp', effectiveArgs],
      ['py', ['-m', 'yt_dlp', ...effectiveArgs]],
      ['python', ['-m', 'yt_dlp', ...effectiveArgs]],
      ['python3', ['-m', 'yt_dlp', ...effectiveArgs]]
    );

    let lastErr: Error | null = null;
    for (const [cmd, args] of candidates) {
      try {
        return await this._spawnProcess(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'] });
      } catch (err: unknown) {
        if (isErrnoException(err) && err.code === 'ENOENT') {
          if (!lastErr) {
            lastErr = err instanceof Error ? err : new Error(String(err));
          }
          continue;
        }
        throw err;
      }
    }

    throw new Error(`yt-dlp not found (${lastErr?.message ?? 'command not available'})`);
  },

  _isYtDlpVerboseEnabled() {
    if (!Array.isArray(this.ytdlpExtraArgs) || !this.ytdlpExtraArgs.length) return false;
    return this.ytdlpExtraArgs.some((arg: unknown) => {
      const token = String(arg ?? '').trim();
      return token === '--verbose' || token === '-v';
    });
  },

  _trackYtDlpFormatSelection(stderrChunk: unknown) {
    const text = String(stderrChunk ?? '');
    if (!text) return;

    const selectedMatch = text.match(/Downloading\s+\d+\s+format\(s\):\s*([^\r\n]+)/i);
    if (selectedMatch?.[1]) {
      const selectedFormats = String(selectedMatch[1]).trim();
      const itagMatch = selectedFormats.match(/\b(\d{2,4})\b/);
      this._lastYtDlpDiagnostics = {
        ...(this._lastYtDlpDiagnostics ?? {}),
        selectedFormats,
        selectedItag: itagMatch?.[1] ?? this._lastYtDlpDiagnostics?.selectedItag ?? null,
        updatedAt: new Date().toISOString(),
      };
      return;
    }

    const itagMatch = text.match(/[?&]itag=(\d{2,4})\b/i);
    if (itagMatch?.[1]) {
      this._lastYtDlpDiagnostics = {
        ...(this._lastYtDlpDiagnostics ?? {}),
        selectedItag: itagMatch[1],
        updatedAt: new Date().toISOString(),
      };
    }
  },

  async _searchWithYtDlp(query: string, limit = 1) {
    const safeLimit = Math.max(1, Math.min(10, Number.parseInt(String(limit), 10) || 1));
    const searchExpr = `ytsearch${safeLimit}:${query}`;
    const commonArgs = [
      '--ignore-config',
      '--quiet',
      '--no-warnings',
      '--skip-download',
      '--dump-single-json',
    ];

    if (this.ytdlpYoutubeClient) {
      commonArgs.push('--extractor-args', `youtube:player_client=${this.ytdlpYoutubeClient}`);
    }
    const activeCookiesFile = this._getActiveYtDlpCookiesFile?.() ?? null;
    if (activeCookiesFile) {
      commonArgs.push('--cookies', activeCookiesFile);
    }
    if (this.ytdlpCookiesFromBrowser) {
      commonArgs.push('--cookies-from-browser', this.ytdlpCookiesFromBrowser);
    }
    if (this.ytdlpExtraArgs.length) {
      commonArgs.push(...this.ytdlpExtraArgs);
    }

    commonArgs.push(searchExpr);

    const { stdout } = await this._runYtDlpCommandWithProxyFallback(commonArgs, 15_000, {
      context: 'youtube-search',
    });

    if (!stdout?.trim()) return [];
    let payload: unknown;
    try {
      payload = JSON.parse(stdout);
    } catch {
      return [];
    }

    const payloadEntries = readField(payload, 'entries');
    const entries: unknown[] = Array.isArray(payloadEntries)
      ? payloadEntries
      : (payload ? [payload] : []);

    return entries
      .map((entry): YtDlpSearchResult | null => {
        const id = String(readField(entry, 'id') ?? '').trim();
        const url = String(readField(entry, 'webpage_url') ?? readField(entry, 'url') ?? '').trim() || (id ? `https://www.youtube.com/watch?v=${id}` : null);
        const title = String(readField(entry, 'title') ?? '').trim();
        if (!url || !title) return null;
        return {
          title,
          url,
          duration: readField(entry, 'duration') ?? null,
          thumbnailUrl: pickThumbnailUrlFromItem(entry),
          artist: pickTrackArtistFromMetadata(entry),
        };
      })
      .filter((result): result is YtDlpSearchResult => result !== null);
  },

  async _runYtDlpCommand(args: string[], timeoutMs = 12_000) {
    const nativeCandidates: string[] = [];
    if (this.ytdlpBin) nativeCandidates.push(this.ytdlpBin);
    nativeCandidates.push('yt-dlp', 'yt_dlp');
    const pythonCandidates = ['py', 'python', 'python3'];

    const tryCandidates = async (candidates: string[], options: { stopAfterFirstExecutionFailure?: boolean } = {}) => {
      const { stopAfterFirstExecutionFailure = false } = options;
      let lastErr: Error | null = null;

      for (const cmd of candidates) {
        let proc: SpawnedProcess;
        try {
          if (isPythonModuleCommand(cmd)) {
            proc = await this._spawnProcess(cmd, ['-m', 'yt_dlp', ...args], {
              stdio: ['ignore', 'pipe', 'pipe'],
            });
          } else {
            proc = await this._spawnProcess(cmd, args, {
              stdio: ['ignore', 'pipe', 'pipe'],
            });
          }
        } catch (err: unknown) {
          if (isErrnoException(err) && err.code === 'ENOENT') {
            lastErr = err instanceof Error ? err : new Error(String(err));
            continue;
          }
          throw err;
        }

        const output = await this._collectProcessOutput(proc, timeoutMs);

        if (output.code === 0) return output;
        lastErr = new Error(output.stderr?.trim() || `yt-dlp exited with code ${output.code}`);
        if (stopAfterFirstExecutionFailure) {
          throw lastErr;
        }
      }

      throw lastErr ?? new Error('yt-dlp command failed');
    };

    try {
      return await tryCandidates(nativeCandidates, { stopAfterFirstExecutionFailure: true });
    } catch (err: unknown) {
      if (isErrnoException(err) && err.code === 'ENOENT') {
        return await tryCandidates(pythonCandidates);
      }
      throw err instanceof Error ? err : new Error(String(err));
    }
  },

  async _runYtDlpCommandWithProxyFallback(
    args: string[],
    timeoutMs = 12_000,
    options: { context?: string | null } = {}
  ) {
    try {
      return await this._runYtDlpCommand(args, timeoutMs);
    } catch (err: unknown) {
      const proxyUrl = String(this.ytdlpProxyUrl ?? '').trim();
      if (!proxyUrl || !isRetryableYtDlpProxyError(err)) {
        throw err;
      }

      this.logger?.warn?.('yt-dlp command failed, retrying with configured proxy', {
        context: options.context ?? null,
        error: err instanceof Error ? err.message : String(err),
      });
      return this._runYtDlpCommand(this._withYtDlpProxyArgs(args, proxyUrl), timeoutMs);
    }
  },

  async _probeHttpAudioTrack(url: string, timeoutMs = 15_000) {
    const ffprobeBin = this.ffmpegBin.endsWith('ffmpeg')
      ? this.ffmpegBin.replace(/ffmpeg(?:\.exe)?$/i, (match: string) => match.toLowerCase().endsWith('.exe') ? 'ffprobe.exe' : 'ffprobe')
      : 'ffprobe';
    const args = [
      '-user_agent', HTTP_STREAM_USER_AGENT,
      '-v', 'error',
      '-show_entries', 'format=duration:format_tags:stream=duration,codec_type:stream_tags=title,artist',
      '-of', 'json',
      url,
    ];

    const proc = await this._spawnProcess(ffprobeBin, args, {
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    const { stdout } = await this._collectProcessOutput(proc, timeoutMs).catch(() => ({ stdout: '' }));
    if (!stdout?.trim()) return null;

    let payload: unknown;
    try {
      payload = JSON.parse(stdout);
    } catch {
      return null;
    }

    const format = readField(payload, 'format');
    const streams = readField(payload, 'streams');
    const streamList: unknown[] = Array.isArray(streams) ? streams : [];
    const formatTags = readField(format, 'tags');
    const firstStreamTags = readField(readField(streams, '0'), 'tags');
    const durationCandidates: unknown[] = [
      readField(format, 'duration'),
      ...streamList.map((stream) => readField(stream, 'duration') ?? null),
    ];
    const durationRaw = durationCandidates
      .map((value) => Number.parseFloat(String(value ?? '')))
      .find((value) => Number.isFinite(value) && value > 0) ?? null;
    const durationSec = typeof durationRaw === 'number' && durationRaw > 0
      ? Math.max(1, Math.round(durationRaw))
      : null;

    return {
      durationSec,
      title: String(readField(formatTags, 'title') ?? readField(firstStreamTags, 'title') ?? '').trim() || null,
      artist: String(readField(formatTags, 'artist') ?? readField(firstStreamTags, 'artist') ?? '').trim() || null,
      stationName: String(readField(formatTags, 'icy-name') ?? readField(formatTags, 'ice-name') ?? '').trim() || null,
      hasAudio: streamList.some((stream) => readField(stream, 'codec_type') === 'audio'),
    };
  },

  async _resolveYtDlpStreamUrl(
    url: string,
    formatSelector: string | null = 'bestaudio/best',
    includeClientArg: boolean | string | null = true,
    options: { proxyUrl?: string | null } = {}
  ) {
    const args = [
      '--ignore-config',
      '--quiet',
      '--no-warnings',
      '--no-playlist',
    ];

    if (formatSelector) {
      args.push('-f', formatSelector);
    }
    const clientArg = this._resolveYtDlpClientArg(includeClientArg);
    if (clientArg) {
      args.push('--extractor-args', `youtube:player_client=${clientArg}`);
    }
    const activeCookiesFile = this._getActiveYtDlpCookiesFile?.() ?? null;
    if (activeCookiesFile) {
      args.push('--cookies', activeCookiesFile);
    }
    if (this.ytdlpCookiesFromBrowser) {
      args.push('--cookies-from-browser', this.ytdlpCookiesFromBrowser);
    }
    if (this.ytdlpExtraArgs.length) {
      args.push(...this.ytdlpExtraArgs);
    }

    const effectiveArgs = this._withYtDlpProxyArgs(args, options.proxyUrl);
    effectiveArgs.push('--get-url', url);

    const { stdout } = await this._runYtDlpCommand(effectiveArgs, 20_000);
    const lines = String(stdout ?? '')
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean);

    return lines[0] ?? null;
  },

  _collectProcessOutput(proc: ProcessOutputSource, timeoutMs = 12_000) {
    return new Promise<ProcessOutput>((resolve, reject) => {
      let settled = false;
      let stdout = '';
      let stderr = '';

      const timeout = setTimeout(() => {
        if (settled) return;
        settled = true;
        proc.kill?.('SIGKILL');
        reject(new Error('yt-dlp metadata command timed out.'));
      }, timeoutMs);

      proc.stdout?.setEncoding?.('utf8');
      proc.stderr?.setEncoding?.('utf8');
      proc.stdout?.on?.('data', (chunk: unknown) => {
        stdout = `${stdout}${chunk}`.slice(-2_000_000);
      });
      proc.stderr?.on?.('data', (chunk: unknown) => {
        stderr = `${stderr}${chunk}`.slice(-8_192);
      });

      proc.once?.('error', (err: unknown) => {
        if (settled) return;
        settled = true;
        clearTimeout(timeout);
        reject(err instanceof Error ? err : new Error(String(err)));
      });

      proc.once?.('close', (code: unknown, signal: unknown) => {
        if (settled) return;
        settled = true;
        clearTimeout(timeout);
        const exitCode = typeof code === 'number' && Number.isFinite(code) ? code : 1;
        if (signal) {
          reject(new Error(`yt-dlp metadata command terminated by signal ${signal}.`));
          return;
        }
        resolve({ code: exitCode, stdout, stderr });
      });
    });
  },

  _awaitProcessOutput(proc: ProcessOutputSource, timeoutMs = 5_000) {
    return new Promise<void>((resolve, reject) => {
      let settled = false;
      let sawOutput = false;
      const timeout = setTimeout(() => {
        if (settled || sawOutput) return;
        cleanup();
        reject(new Error('yt-dlp did not produce audio output in time.'));
      }, timeoutMs);

      const onData = () => {
        sawOutput = true;
        if (settled) return;
        cleanup();
        resolve();
      };

      const onClose = (code: unknown, signal: unknown) => {
        if (settled || sawOutput) return;
        cleanup();
        const codeLabel = code == null ? 'unknown' : String(code);
        const signalLabel = signal ? `, signal=${signal}` : '';
        reject(new Error(`yt-dlp exited before output (code=${codeLabel}${signalLabel}).`));
      };

      const onError = (err: unknown) => {
        if (settled || sawOutput) return;
        cleanup();
        reject(err instanceof Error ? err : new Error(String(err)));
      };

      const cleanup = () => {
        settled = true;
        clearTimeout(timeout);
        proc.stdout?.off?.('data', onData);
        proc.off?.('close', onClose);
        proc.off?.('error', onError);
      };

      proc.stdout?.on?.('data', onData);
      proc.on?.('close', onClose);
      proc.on?.('error', onError);
    });
  },

  _awaitYtDlpStartupGrace(proc: ProcessOutputSource, timeoutMs = 750) {
    return new Promise<void>((resolve, reject) => {
      let settled = false;

      const timeout = setTimeout(() => {
        if (settled) return;
        cleanup();
        resolve();
      }, Math.max(0, timeoutMs));

      const onData = () => {
        if (settled) return;
        cleanup();
        resolve();
      };

      const onClose = (code: unknown, signal: unknown) => {
        if (settled) return;
        cleanup();
        const codeLabel = code == null ? 'unknown' : String(code);
        const signalLabel = signal ? `, signal=${signal}` : '';
        reject(new Error(`yt-dlp exited before startup grace completed (code=${codeLabel}${signalLabel}).`));
      };

      const onError = (err: unknown) => {
        if (settled) return;
        cleanup();
        reject(err instanceof Error ? err : new Error(String(err)));
      };

      const cleanup = () => {
        settled = true;
        clearTimeout(timeout);
        proc.stdout?.off?.('data', onData);
        proc.off?.('close', onClose);
        proc.off?.('error', onError);
      };

      proc.stdout?.on?.('data', onData);
      proc.on?.('close', onClose);
      proc.on?.('error', onError);
    });
  },

  _awaitInitialPlaybackChunk(
    stream: ProcessEventEmitterLike | null | undefined,
    proc: ProcessEventEmitterLike | null | undefined,
    timeoutMs = 8_000
  ) {
    if (!stream?.once || !stream?.off) {
      return Promise.resolve();
    }

    return new Promise<void>((resolve, reject) => {
      let settled = false;
      const timeout = setTimeout(() => {
        if (settled) return;
        cleanup();
        reject(new Error('Playback pipeline did not produce audio output in time.'));
      }, timeoutMs);

      const onData = () => {
        if (settled) return;
        cleanup();
        resolve();
      };

      const onStreamError = (err: unknown) => {
        if (settled) return;
        cleanup();
        reject(err instanceof Error ? err : new Error(String(err)));
      };

      const onProcError = (err: unknown) => {
        if (settled) return;
        cleanup();
        reject(err instanceof Error ? err : new Error(String(err)));
      };

      const onProcClose = (code: unknown, signal: unknown) => {
        if (settled) return;
        cleanup();
        const codeLabel = code == null ? 'unknown' : String(code);
        const signalLabel = signal ? `, signal=${signal}` : '';
        reject(new Error(`Playback pipeline exited before audio output (code=${codeLabel}${signalLabel}).`));
      };

      const cleanup = () => {
        settled = true;
        clearTimeout(timeout);
        stream.off?.('data', onData);
        stream.off?.('error', onStreamError);
        proc?.off?.('error', onProcError);
        proc?.off?.('close', onProcClose);
      };

      stream.once?.('data', onData);
      stream.once?.('error', onStreamError);
      proc?.once?.('error', onProcError);
      proc?.once?.('close', onProcClose);
    });
  },

  _getInitialPlaybackChunkTimeoutMs(
    track: InitialPlaybackChunkTrack | null | undefined,
    options: { hint?: string | null } = { hint: null }
  ) {
    const seekSec = Math.max(0, Number.parseInt(String(track?.seekStartSec ?? 0), 10) || 0);
    const normalizedHint = String(options?.hint ?? '').trim().toLowerCase();
    const isYouTubeTrack = String(track?.source ?? '').startsWith('youtube')
      || /(?:youtube\.com|youtu\.be)/i.test(String(track?.url ?? ''));
    const startupRetryAttempt = Math.max(0, Number.parseInt(String(track?.startupRetryCount ?? 0), 10) || 0);
    if (seekSec <= 0) {
      if (normalizedHint === 'skip') {
        return isYouTubeTrack
          ? 10_000 + (startupRetryAttempt * 10_000)
          : 6_000;
      }
      return isYouTubeTrack
        ? 12_000 + (startupRetryAttempt * 10_000)
        : 8_000;
    }

    return Math.min(60_000, 8_000 + (seekSec * 10));
  },

  _spawnProcess(cmd: string, args: string[], options: SpawnOptions) {
    return new Promise<SpawnedProcess>((resolve, reject) => {
      const proc = spawn(cmd, args, options);
      let settled = false;

      proc.once('spawn', () => {
        settled = true;
        resolve(proc);
      });

      proc.once('error', (err: unknown) => {
        if (!settled) {
          reject(err);
        }
      });
    });
  },
};

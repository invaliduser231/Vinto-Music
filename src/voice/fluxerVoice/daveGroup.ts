import type { FluxerVoiceMedia, FluxerVoiceNative } from './native.ts';
import { VoiceOp, binaryFrame, commitWelcomeFrames } from './protocol.ts';

type DaveGroupOptions = {
  native: FluxerVoiceNative;
  media: FluxerVoiceMedia;
  userId: string;
  connectionId: string;
  sendJson: (op: number, data: unknown) => void;
  sendBinary: (frame: Buffer) => void;
};

export class DaveGroup {
  options: DaveGroupOptions;
  selfMember: string;
  members: Map<string, string>;
  groupId: string | null;
  version: number;
  externalSender: Buffer | null;
  joined: boolean;

  constructor(options: DaveGroupOptions) {
    this.options = options;
    this.selfMember = options.native.daveMemberId(options.userId, options.connectionId);
    this.members = new Map();
    this.groupId = null;
    this.version = 0;
    this.externalSender = null;
    this.joined = false;
  }

  memberId(userId: string, connectionId: string): string {
    return this.options.native.daveMemberId(userId, connectionId);
  }

  addMember(userId: string, connectionId: string): void {
    this.members.set(connectionId, this.memberId(userId, connectionId));
  }

  removeMember(connectionId: string): void {
    const member = this.members.get(connectionId);
    if (!member) return;
    this.members.delete(connectionId);
    this.options.media.removeRemoteAudio(member);
  }

  start(version: number, groupId: string): void {
    this.version = version;
    this.groupId = groupId;
    this._begin();
  }

  setExternalSender(payload: Buffer): void {
    if (this.externalSender && !this.externalSender.equals(payload)) {
      throw new Error('Fluxer Voice changed the pinned DAVE sender.');
    }
    if (this.externalSender) return;
    this.externalSender = Buffer.from(payload);
    this.options.media.daveSetExternalSender(this.externalSender);
  }

  prepareEpoch(epoch: number): void {
    if (epoch === 1 && this.joined) this._begin();
  }

  processProposals(payload: Buffer): void {
    const commit = this.options.media.daveProcessProposals(Buffer.from(payload), this._recognized());
    if (!commit) return;
    for (const frame of commitWelcomeFrames(commit)) this.options.sendBinary(frame);
  }

  processCommit(payload: Buffer): void {
    const transitionId = payload.readUInt16BE(0);
    const result = this.options.media.daveProcessCommit(transitionId, Buffer.from(payload.subarray(2)));
    if (result === 'failed') this._recover(transitionId);
    if (result === 'applied') this._applied(transitionId);
  }

  processWelcome(payload: Buffer): void {
    const transitionId = payload.readUInt16BE(0);
    const joined = this.options.media.daveProcessWelcome(
      transitionId,
      Buffer.from(payload.subarray(2)),
      this._recognized(),
    );
    if (joined) this._applied(transitionId);
    else this._recover(transitionId);
  }

  executeTransition(transitionId: number): void {
    this.options.media.daveExecuteTransition(transitionId);
  }

  _applied(transitionId: number): void {
    this.joined = true;
    if (transitionId === 0) this.executeTransition(0);
    else this.options.sendJson(VoiceOp.DAVE_TRANSITION_READY, { transition_id: transitionId });
  }

  _recover(transitionId: number): void {
    this.options.sendJson(VoiceOp.MLS_INVALID_COMMIT_WELCOME, { transition_id: transitionId });
    this._begin();
  }

  _begin(): void {
    if (this.groupId == null) return;
    this.joined = false;
    this.options.media.daveInit(this.version, this.groupId, this.selfMember);
    if (this.version === 0) return;
    const keyPackage = this.options.media.daveKeyPackage();
    if (!keyPackage) throw new Error('Could not create a DAVE key package.');
    this.options.sendBinary(binaryFrame(VoiceOp.MLS_KEY_PACKAGE, keyPackage));
  }

  _recognized(): string[] {
    return [this.selfMember, ...this.members.values()];
  }
}

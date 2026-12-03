import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { once } from 'node:events';
import { resolve } from 'node:path';
import { Readable } from 'node:stream';
import {
  ChannelType, Client, Events, GatewayIntentBits, MessageFlags,
  PermissionFlagsBits, SlashCommandBuilder,
} from 'discord.js';
import {
  AudioPlayerStatus, VoiceConnectionStatus, createAudioPlayer, createAudioResource,
  entersState, joinVoiceChannel,
} from '@discordjs/voice';
import { openStore } from './store.js';
import { speechSegments, spokenText } from './language.js';
import { createCoordinator } from './coordinator.js';
import { MAX_SAMPLES, UserError, discordSample } from './samples.js';
import { qwenLanguages, voicebox } from './voicebox.js';

const { DISCORD_TOKEN, DISCORD_GUILD_ID } = process.env;
if (!DISCORD_TOKEN || !/^\d{17,20}$/.test(DISCORD_GUILD_ID ?? '')) {
  throw new Error('Set DISCORD_TOKEN and DISCORD_GUILD_ID before starting the bot.');
}
const dataDir = resolve(process.env.DATA_DIR ?? 'data');
mkdirSync(dataDir, { recursive: true });
const store = openStore(resolve(dataDir, 'voices.sqlite'));
const api = voicebox(process.env.VOICEBOX_URL ?? 'http://127.0.0.1:17493');
const client = new Client({
  intents: [
    GatewayIntentBits.Guilds, GatewayIntentBits.GuildMessages,
    GatewayIntentBits.GuildVoiceStates, GatewayIntentBits.MessageContent,
  ],
});
const coordinatorPort = process.env.TTS_COORDINATOR_PORT;
const coordinator = coordinatorPort && createCoordinator(store, {
  async isMember(userId) {
    const guild = client.guilds.cache.get(DISCORD_GUILD_ID);
    return Boolean(await guild?.members.fetch({ user: userId, force: true }).catch(() => null));
  },
});
if (coordinator && store.allProfiles().some(({ voiceId }) => !store.sampleCount(voiceId))) {
  throw new Error('Import the existing Voicebox samples into the bot database before enabling the coordinator.');
}

const command = new SlashCommandBuilder().setName('tts').setDescription('통화방 맞춤 음성 읽기')
  .addSubcommand((sub) => sub.setName('join').setDescription('내 음성 채널에서 채팅 읽기 시작'))
  .addSubcommand((sub) => sub.setName('leave').setDescription('채팅 읽기를 끝내고 음성 채널에서 나가기'))
  .addSubcommand((sub) => sub.setName('register').setDescription('동의를 받은 음성 샘플 등록 또는 추가 (최대 3개)')
    .addAttachmentOption((opt) => opt.setName('sample').setDescription('음성 샘플 파일').setRequired(true))
    .addStringOption((opt) => opt.setName('transcript').setDescription('샘플에서 실제로 말한 내용')
      .setMaxLength(1000).setRequired(true))
    .addUserOption((opt) => opt.setName('member').setDescription('등록 대상 멤버 (관리자용)'))
    .addBooleanOption((opt) => opt.setName('replace').setDescription('기존 샘플 전체를 새 녹음 하나로 교체')))
  .addSubcommand((sub) => sub.setName('share').setDescription('다른 멤버에게 내 목소리 사용 허용')
    .addBooleanOption((opt) => opt.setName('enabled').setDescription('공유 여부').setRequired(true)))
  .addSubcommand((sub) => sub.setName('voice').setDescription('읽기에 사용할 목소리 선택')
    .addUserOption((opt) => opt.setName('speaker').setDescription('비워 두면 내 목소리')));
if (coordinator) {
  command.addSubcommand((sub) => sub.setName('worker').setDescription('내 PC를 연결할 비공개 합성 키 발급 또는 재발급'));
}

let session;
const registering = new Set();

function stopSession(current = session) {
  if (!current || session !== current) return;
  session = undefined;
  current.abort.abort();
  current.queue.length = 0;
  current.player.stop(true);
  if (current.connection.state.status !== VoiceConnectionStatus.Destroyed) current.connection.destroy();
}

async function join(interaction) {
  const channel = interaction.guild.voiceStates.cache.get(interaction.user.id)?.channel;
  if (channel?.type !== ChannelType.GuildVoice) {
    throw new UserError('먼저 일반 음성 채널에 들어가 주세요.');
  }
  if (session) {
    if (session.channelId !== channel.id) throw new UserError('봇이 이미 다른 통화방에서 읽고 있습니다.');
    if (session.connection.state.status === VoiceConnectionStatus.Ready) return '이미 이 통화방에서 읽고 있습니다.';
    throw new UserError('통화방에 연결 중입니다. 잠시 후 다시 시도해 주세요.');
  }
  if (!channel.joinable || !channel.speakable ||
      !channel.permissionsFor(client.user)?.has(PermissionFlagsBits.ViewChannel)) {
    throw new UserError('이 음성 채널에서 봇에 채널 보기, 연결, 말하기 권한을 부여해 주세요.');
  }

  const player = createAudioPlayer();
  const connection = joinVoiceChannel({
    channelId: channel.id,
    guildId: interaction.guildId,
    adapterCreator: interaction.guild.voiceAdapterCreator,
    selfDeaf: true,
  });
  const current = {
    channelId: channel.id, ownerId: interaction.user.id, queue: [],
    player, connection, abort: new AbortController(), draining: false,
  };
  session = current;
  player.on('error', (error) => console.error('Audio player:', error.message));
  connection.on('error', (error) => console.error('Voice connection:', error.message));
  connection.on(VoiceConnectionStatus.Destroyed, () => stopSession(current));
  connection.subscribe(player);
  try {
    await entersState(connection, VoiceConnectionStatus.Ready, 20_000);
  } catch {
    stopSession(current);
    throw new UserError('음성 채널에 연결하지 못했습니다.');
  }
  return '이 통화방의 채팅을 읽습니다. 내 목소리는 /tts register로 등록하세요.';
}

async function register(interaction, isAdmin) {
  const member = interaction.options.getUser('member') ?? interaction.user;
  if (member.id !== interaction.user.id && !isAdmin) {
    throw new UserError('다른 멤버의 음성은 관리자만 등록할 수 있습니다.');
  }
  if (member.bot || !await interaction.guild.members.fetch(member.id).catch(() => null)) {
    throw new UserError('이 서버의 멤버를 선택해 주세요.');
  }
  const transcript = interaction.options.getString('transcript', true).trim();
  if (!transcript) throw new UserError('샘플에 나온 실제 문장을 입력해 주세요.');
  if (registering.has(member.id)) throw new UserError('이 멤버의 음성을 처리 중입니다.');
  registering.add(member.id);
  let nextId;
  try {
    const previous = store.getProfile(member.id);
    const replace = interaction.options.getBoolean('replace') ?? false;
    const appending = previous && !replace;
    let count = 0;
    if (appending) {
      count = coordinator ? store.sampleCount(previous.voiceId) : (await api.listSamples(previous.voiceId)).length;
      if (count >= MAX_SAMPLES) throw new UserError('음성 샘플은 최대 3개까지 등록할 수 있습니다.');
    }
    const sample = await discordSample(interaction.options.getAttachment('sample', true), transcript);
    if (appending) {
      if (coordinator) {
        if (!store.appendRecording(previous.voiceId, sample)) {
          throw new UserError('음성 샘플은 최대 3개까지 등록할 수 있습니다.');
        }
      } else {
        await api.addSample(previous.voiceId, sample);
      }
      return `음성 샘플을 추가했습니다. 현재 ${count + 1}/${MAX_SAMPLES}개입니다.`;
    }
    if (coordinator) {
      store.replaceRecordings(member.id, randomUUID(), [sample]);
      return '맞춤 음성을 저장했습니다. 현재 1/3개입니다.';
    }
    nextId = await api.createProfile(
      `Discord ${member.id} ${randomUUID()}`,
      [sample],
    );
    store.setProfile(member.id, nextId);
    if (previous) await api.deleteProfile(previous.voiceId).catch(() => {
      console.warn('An old Voicebox profile could not be removed:', previous.voiceId);
    });
  } catch (error) {
    if (nextId) await api.deleteProfile(nextId).catch(() => {});
    throw error;
  } finally {
    registering.delete(member.id);
  }
  return '맞춤 음성을 저장했습니다. 현재 1/3개입니다.';
}

async function handleCommand(interaction) {
  if (!interaction.isChatInputCommand() || interaction.guildId !== DISCORD_GUILD_ID ||
      interaction.commandName !== 'tts') return;
  await interaction.deferReply({ flags: MessageFlags.Ephemeral });
  const isAdmin = interaction.memberPermissions?.has(PermissionFlagsBits.Administrator) ?? false;
  try {
    let result;
    switch (interaction.options.getSubcommand()) {
      case 'join':
        result = await join(interaction);
        break;
      case 'leave':
        if (!session) throw new UserError('현재 참여 중인 통화방이 없습니다.');
        if (!isAdmin && session.ownerId !== interaction.user.id &&
            interaction.guild.voiceStates.cache.get(interaction.user.id)?.channelId !== session.channelId) {
          throw new UserError('현재 통화방에 참여 중인 멤버나 관리자만 봇을 내보낼 수 있습니다.');
        }
        stopSession();
        result = '읽기를 종료했습니다.';
        break;
      case 'register':
        result = await register(interaction, isAdmin);
        break;
      case 'worker':
        if (!coordinator) throw new UserError('현재는 로컬 실행 모드입니다.');
        result = `합성 PC 키입니다. 본인 PC의 .env.worker에만 저장하세요. 재발급하면 이전 키는 만료됩니다.\n\`${coordinator.issueCredential(interaction.user.id)}\``;
        break;
      case 'share': {
        const enabled = interaction.options.getBoolean('enabled', true);
        if (!store.setShare(interaction.user.id, enabled)) throw new UserError('먼저 내 음성을 등록해 주세요.');
        result = enabled ? '다른 멤버가 내 목소리를 선택할 수 있습니다.' : '일반 멤버에 대한 공유를 껐습니다.';
        break;
      }
      case 'voice': {
        const speaker = interaction.options.getUser('speaker') ?? interaction.user;
        if (!store.chooseVoice(interaction.user.id, speaker.id, isAdmin)) {
          throw new UserError('등록되어 있고 사용할 수 있는 음성을 선택해 주세요.');
        }
        result = '읽기에 사용할 목소리를 저장했습니다.';
        break;
      }
    }
    await interaction.editReply(result);
  } catch (error) {
    if (!(error instanceof UserError)) console.error('TTS command failed:', error.message);
    await interaction.editReply(error instanceof UserError ? error.message : '처리하지 못했습니다. 잠시 후 다시 시도해 주세요.');
  }
}

function voiceFor(message, current) {
  if (session !== current || message.guild.voiceStates.cache.get(message.author.id)?.channelId !== current.channelId) return;
  const member = message.guild.members.cache.get(message.author.id) ?? message.member;
  return store.voiceFor(message.author.id, member?.permissions.has(PermissionFlagsBits.Administrator) ?? false);
}

async function speak(message, text, current, profileId) {
  const detected = speechSegments(text);
  const segments = detected.filter(({ language }) => qwenLanguages.has(language));
  if (segments.length !== detected.length) void message.react('⚠️').catch(() => {});
  if (!segments.length) return;
  const utterance = new AbortController();
  const signal = AbortSignal.any([current.abort.signal, utterance.signal]);
  // Attach the rejection handler immediately because generation overlaps playback.
  const generate = (segment) => (coordinator ?? api).generate(
    profileId, segment, AbortSignal.any([signal, AbortSignal.timeout(100_000)]),
  ).then(
    (wav) => ({ wav }), (error) => ({ error }),
  );
  let ready = generate(segments[0]);
  try {
    for (const next of segments.slice(1).concat(null)) {
      const { wav, error } = await ready;
      if (voiceFor(message, current) !== profileId) return;
      if (error) throw error;
      current.player.play(createAudioResource(Readable.from([wav])));
      if (next) ready = generate(next);
      await entersState(current.player, AudioPlayerStatus.Idle, 120_000);
    }
  } finally {
    utterance.abort();
  }
}

async function drain(current) {
  if (current.draining) return;
  current.draining = true;
  try {
    while (session === current && current.queue.length) {
      const { message, text } = current.queue.shift();
      try {
        const profileId = voiceFor(message, current);
        if (!profileId) continue;
        await entersState(current.connection, VoiceConnectionStatus.Ready, 10_000);
        if (current.abort.signal.aborted) break;
        await speak(message, text, current, profileId);
      } catch (error) {
        current.player.stop(true);
        if (!current.abort.signal.aborted) {
          console.error('TTS playback failed:', error.message);
          await message.react('⚠️').catch(() => {});
        }
      }
    }
  } finally {
    current.draining = false;
  }
}

client.once(Events.ClientReady, async () => {
  try {
    const guild = await client.guilds.fetch(DISCORD_GUILD_ID);
    await guild.commands.create(command.toJSON());
    if (coordinator) {
      const port = Number(coordinatorPort);
      if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Invalid TTS_COORDINATOR_PORT.');
      coordinator.server.listen(port, '127.0.0.1');
      await once(coordinator.server, 'listening');
      console.log('Synthesis coordinator is ready.');
    } else {
      void api.preload().catch((error) => console.warn('Qwen3-TTS preload failed:', error.message));
    }
    console.log('Discord TTS is ready.');
  } catch (error) {
    console.error('Could not register Discord command:', error.message);
    client.destroy();
    process.exitCode = 1;
  }
});

client.on(Events.InteractionCreate, (interaction) => {
  handleCommand(interaction).catch((error) => console.error('Discord interaction failed:', error.message));
});
client.on(Events.VoiceStateUpdate, (_oldState, state) => {
  if (session && state.id === client.user.id && state.guild.id === DISCORD_GUILD_ID &&
      state.channelId !== session.channelId) stopSession();
});
client.on(Events.MessageCreate, (message) => {
  const current = session;
  if (!current || message.author.bot || message.webhookId || message.guildId !== DISCORD_GUILD_ID ||
      message.channelId !== current.channelId ||
      message.guild.voiceStates.cache.get(message.author.id)?.channelId !== current.channelId) return;

  const text = spokenText(message.content);
  if (!text) return;
  if (text.length > 300 || current.queue.length >= 15 || !voiceFor(message, current)) {
    void message.react('⚠️').catch(() => {});
    return;
  }
  current.queue.push({ message, text });
  drain(current).catch((error) => console.error('TTS queue failed:', error.message));
});

process.once('SIGTERM', shutdown);
process.once('SIGINT', shutdown);
function shutdown() {
  stopSession();
  client.destroy();
  coordinator?.server.close();
}
await client.login(DISCORD_TOKEN);

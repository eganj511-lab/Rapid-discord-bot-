const crypto = require('crypto');
const {
  Client,
  GatewayIntentBits,
  REST,
  Routes,
  SlashCommandBuilder,
  PermissionFlagsBits,
  EmbedBuilder,
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  ModalBuilder,
  TextInputBuilder,
  TextInputStyle,
  MessageFlags,
} = require('discord.js');

const { DISCORD_TOKEN, CLIENT_ID, GUILD_ID, VERIFIED_ROLE_ID } = process.env;

for (const [k, v] of Object.entries({ DISCORD_TOKEN, CLIENT_ID, GUILD_ID, VERIFIED_ROLE_ID })) {
  if (!v) {
    console.error(`Missing env var: ${k}`);
    process.exit(1);
  }
}

// ---- config ----
const PUZZLE_TTL_MS = 2 * 60 * 1000; // time allowed to solve
const MAX_ATTEMPTS = 3;              // wrong answers before lockout
const LOCKOUT_MS = 60 * 1000;        // lockout length after too many fails

const VERIFY_BUTTON_ID = 'verify_start';

// userId -> { token, type, answer, attempts, expires }
const sessions = new Map();
// userId -> timestamp when lockout ends
const lockouts = new Map();

const client = new Client({ intents: [GatewayIntentBits.Guilds] });

const commands = [
  new SlashCommandBuilder()
    .setName('setup-verify')
    .setDescription('Post the verification panel in this channel')
    .setDefaultMemberPermissions(PermissionFlagsBits.Administrator)
    .toJSON(),
];

// ---- helpers ----
const rand = (min, max) => Math.floor(Math.random() * (max - min + 1)) + min;
const shuffle = (arr) => {
  for (let i = arr.length - 1; i > 0; i--) {
    const j = rand(0, i);
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
  return arr;
};

// Builds a fresh puzzle, stores the session, returns a message payload.
function buildPuzzle(userId, attempts = 0) {
  const token = crypto.randomBytes(4).toString('hex');
  const type = Math.random() < 0.5 ? 'grid' : 'math';

  if (type === 'grid') {
    const decoys = shuffle(['🐶', '🐱', '🦊', '🐸', '🐵', '🐼', '🦁', '🐧', '🐙', '🐢']).slice(0, 5);
    const options = shuffle([...decoys, '🤖']);
    const answer = options.indexOf('🤖');

    sessions.set(userId, { token, type, answer, attempts, expires: Date.now() + PUZZLE_TTL_MS });

    const row = new ActionRowBuilder().addComponents(
      options.map((emoji, i) =>
        new ButtonBuilder()
          .setCustomId(`pz_grid:${token}:${i}`)
          .setEmoji(emoji)
          .setStyle(ButtonStyle.Secondary)
      )
    );

    return {
      content: `**Puzzle:** click the robot 🤖  (attempt ${attempts + 1}/${MAX_ATTEMPTS})`,
      components: [row],
    };
  }

  // math puzzle
  const a = rand(3, 20);
  const b = rand(2, 12);
  const op = ['+', '-', '×'][rand(0, 2)];
  const answer = op === '+' ? a + b : op === '-' ? a - b : a * b;

  sessions.set(userId, { token, type, answer: String(answer), attempts, expires: Date.now() + PUZZLE_TTL_MS });

  const row = new ActionRowBuilder().addComponents(
    new ButtonBuilder()
      .setCustomId(`pz_math_open:${token}`)
      .setLabel('Enter answer')
      .setStyle(ButtonStyle.Primary)
  );

  return {
    content: `**Puzzle:** what is \`${a} ${op} ${b}\` ?  (attempt ${attempts + 1}/${MAX_ATTEMPTS})`,
    components: [row],
  };
}

// Returns the live session if token matches and hasn't expired, else null.
function getSession(userId, token) {
  const s = sessions.get(userId);
  if (!s || s.token !== token) return null;
  if (Date.now() > s.expires) {
    sessions.delete(userId);
    return null;
  }
  return s;
}

// Buttons edit the puzzle message in place; modal submits send a new ephemeral reply.
function respond(interaction, payload) {
  if (interaction.isButton()) return interaction.update(payload);
  return interaction.reply({ ...payload, flags: MessageFlags.Ephemeral });
}

async function passPuzzle(interaction) {
  sessions.delete(interaction.user.id);
  await interaction.member.roles.add(VERIFIED_ROLE_ID, 'Passed robot puzzle');
  await respond(interaction, { content: '✅ Puzzle solved. You are verified. Welcome!', components: [] });
}

async function failPuzzle(interaction, session) {
  const attempts = session.attempts + 1;
  if (attempts >= MAX_ATTEMPTS) {
    sessions.delete(interaction.user.id);
    lockouts.set(interaction.user.id, Date.now() + LOCKOUT_MS);
    await respond(interaction, {
      content: `❌ Too many wrong answers. Try again in ${Math.round(LOCKOUT_MS / 1000)}s.`,
      components: [],
    });
    return;
  }
  const next = buildPuzzle(interaction.user.id, attempts);
  next.content = `❌ Wrong. ${next.content}`;
  await respond(interaction, next);
}

async function expired(interaction) {
  await respond(interaction, {
    content: '⌛ That puzzle expired. Click **Verify** on the panel to get a new one.',
    components: [],
  });
}

// ---- startup ----
client.once('clientReady', async () => {
  console.log(`Logged in as ${client.user.tag}`);
  try {
    const rest = new REST({ version: '10' }).setToken(DISCORD_TOKEN);
    await rest.put(Routes.applicationGuildCommands(CLIENT_ID, GUILD_ID), { body: commands });
    console.log('Slash commands registered.');
  } catch (err) {
    console.error('Failed to register commands:', err);
  }
});

// periodic cleanup so the maps don't grow forever
setInterval(() => {
  const now = Date.now();
  for (const [id, s] of sessions) if (now > s.expires) sessions.delete(id);
  for (const [id, t] of lockouts) if (now > t) lockouts.delete(id);
}, 60 * 1000).unref();

// ---- interactions ----
client.on('interactionCreate', async (interaction) => {
  try {
    // /setup-verify -> posts the panel
    if (interaction.isChatInputCommand() && interaction.commandName === 'setup-verify') {
      const embed = new EmbedBuilder()
        .setTitle('Verification')
        .setDescription('Click **Verify** and solve a quick puzzle to prove you are not a robot and unlock the server.')
        .setColor(0x57f287);

      const row = new ActionRowBuilder().addComponents(
        new ButtonBuilder().setCustomId(VERIFY_BUTTON_ID).setLabel('Verify').setStyle(ButtonStyle.Success)
      );

      await interaction.channel.send({ embeds: [embed], components: [row] });
      await interaction.reply({ content: 'Verification panel posted.', flags: MessageFlags.Ephemeral });
      return;
    }

    // Verify button on the panel -> start a puzzle
    if (interaction.isButton() && interaction.customId === VERIFY_BUTTON_ID) {
      if (interaction.member.roles.cache.has(VERIFIED_ROLE_ID)) {
        return interaction.reply({ content: 'You are already verified.', flags: MessageFlags.Ephemeral });
      }

      const lockedUntil = lockouts.get(interaction.user.id);
      if (lockedUntil && Date.now() < lockedUntil) {
        const secs = Math.ceil((lockedUntil - Date.now()) / 1000);
        return interaction.reply({ content: `Slow down. Try again in ${secs}s.`, flags: MessageFlags.Ephemeral });
      }

      const puzzle = buildPuzzle(interaction.user.id);
      return interaction.reply({ ...puzzle, flags: MessageFlags.Ephemeral });
    }

    // Grid puzzle answer
    if (interaction.isButton() && interaction.customId.startsWith('pz_grid:')) {
      const [, token, idx] = interaction.customId.split(':');
      const session = getSession(interaction.user.id, token);
      if (!session) return expired(interaction);

      if (Number(idx) === session.answer) return passPuzzle(interaction);
      return failPuzzle(interaction, session);
    }

    // Math puzzle: open the modal
    if (interaction.isButton() && interaction.customId.startsWith('pz_math_open:')) {
      const token = interaction.customId.split(':')[1];
      const session = getSession(interaction.user.id, token);
      if (!session) return expired(interaction);

      const modal = new ModalBuilder().setCustomId(`pz_math_modal:${token}`).setTitle('Verification puzzle');
      modal.addComponents(
        new ActionRowBuilder().addComponents(
          new TextInputBuilder()
            .setCustomId('answer')
            .setLabel('Your answer')
            .setStyle(TextInputStyle.Short)
            .setRequired(true)
            .setMaxLength(6)
        )
      );
      return interaction.showModal(modal);
    }

    // Math puzzle: modal submitted
    if (interaction.isModalSubmit() && interaction.customId.startsWith('pz_math_modal:')) {
      const token = interaction.customId.split(':')[1];
      const session = getSession(interaction.user.id, token);
      if (!session) return expired(interaction);

      const given = interaction.fields.getTextInputValue('answer').trim();
      if (given === session.answer) return passPuzzle(interaction);
      return failPuzzle(interaction, session);
    }
  } catch (err) {
    console.error('Interaction error:', err);
    const msg = 'Something went wrong. Make sure my role is above the verified role and I have Manage Roles.';
    const payload = { content: msg, flags: MessageFlags.Ephemeral };
    if (interaction.replied || interaction.deferred) await interaction.followUp(payload).catch(() => {});
    else await interaction.reply(payload).catch(() => {});
  }
});

client.login(DISCORD_TOKEN);

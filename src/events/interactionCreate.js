  const verifyCommand = require('../commands/verify');
  const crypto = require('crypto');

  
  const API_BASE_URL = process.env.API_BASE_URL?.trim() || "http://localhost:3000";
  
  // Base58 regex pattern for Solana addresses (32-44 characters)
  const BASE58_REGEX = /^[123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz]{32,44}$/;
  
  // Export the main event handler and pass the `client`
  module.exports = async function (interaction, client) {
    if (interaction.isChatInputCommand()) {
      if (interaction.commandName === 'verify') {
        return verifyCommand.execute(interaction);
      }
    }
  
    if (interaction.isModalSubmit()) {
      if (interaction.customId === 'verificationModal') {
        console.log("✅ Modal submission received!");
  
        const discordId = interaction.user.id;
        const twitterHandle = interaction.fields.getTextInputValue('twitter').trim().replace(/^@+/, '');
        const walletAddress = interaction.fields.getTextInputValue('wallet').trim();
  
        console.log(`📡 Validating wallet address: ${walletAddress}`);
  
        // 🔍 Validate if the wallet address is a valid Solana address
        if (!BASE58_REGEX.test(walletAddress)) {
          console.error("❌ Invalid Solana address format!");
          return await interaction.reply({
            content: '❌ **Invalid wallet address!** Please enter a **valid Solana address** (Base58, 32-44 characters).',
            ephemeral: true,
          });
        }
  
        console.log("✅ Wallet address is valid!");
  
        console.log(`📡 Sending verification request for Discord ID: ${discordId}`);
  
        try {
          await interaction.deferReply({ ephemeral: true });
          const timestamp = Date.now();
          const signature = crypto.createHmac('sha256', process.env.TOKEN)
            .update(`${timestamp}:${discordId}:${walletAddress}`)
            .digest('hex');
  
          const response = await fetch(`${API_BASE_URL}/payment-request`, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'X-Robo-Check-Timestamp': String(timestamp),
              'X-Robo-Check-Signature': signature,
            },
            body: JSON.stringify({ discordId, twitterHandle, walletAddress })
          });
  
          const data = await response.json();
          if (!response.ok) {
            if ([400, 409, 503].includes(response.status) && typeof data.error === 'string') {
              return await interaction.editReply({ content: `❌ ${data.error}`, allowedMentions: { parse: [] } });
            }
            throw new Error(`Server returned ${response.status}`);
          }
          console.log("✅ Received API response:", data);
  
          await interaction.editReply({
            content: `✅ **Verification request received!**\n` +
                     `📌 **Copy this amount:** ${data.amount} SOL\n` +
                     `📩 **Send to:** \`${data.receivingAddress}\`\n` +
                     `**Send from:** \`${walletAddress}\`\n` +
                     (data.receivingAddress === walletAddress
                       ? 'Send the SOL to your own wallet. You only pay the network transaction fee.\n'
                       : '') +
                     `**Expires:** <t:${Math.floor(data.expiresAt / 1000)}:R>`
          });
  
        } catch (error) {
          console.error("❌ Verification error:", error);
          await interaction.editReply({
            content: '❌ An error occurred while processing your verification request. Please try again later.'
          });
        }
      }
    }
  };

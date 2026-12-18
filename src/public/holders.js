const holderListEl = document.getElementById('holderList');
const holderCountEl = document.getElementById('holderCount');
const holderSearchEl = document.getElementById('holderSearch');
const holderSortEl = document.getElementById('holderSort');
const detailTitleEl = document.getElementById('detailTitle');
const detailSubtitleEl = document.getElementById('detailSubtitle');
const detailBodyEl = document.getElementById('detailBody');
const detailsPanelEl = document.querySelector('.details-panel');
const holderLoginEl = document.getElementById('holderLogin');
const holderLoginStatusEl = document.getElementById('holderLoginStatus');
const holderDashboardEl = document.getElementById('holderDashboard');
const voltToken = localStorage.getItem('token');

let allHolders = [];
let activeIndex = null;
let sortMode = 'alpha';
const discordNameMap = {};

const showLogin = (message) => {
  allHolders = [];
  activeIndex = null;
  for (const id of Object.keys(discordNameMap)) delete discordNameMap[id];
  holderListEl.replaceChildren();
  detailTitleEl.textContent = 'Select a holder';
  detailSubtitleEl.textContent = '';
  detailBodyEl.replaceChildren();
  holderDashboardEl.hidden = true;
  holderLoginStatusEl.textContent = message;
  holderLoginEl.hidden = false;
};

const hasVoltSession = () => Boolean(voltToken) && localStorage.getItem('token') === voltToken;

const voltRequest = (url) => fetch(url, {
  headers: { Authorization: `Bearer ${voltToken}` },
  cache: 'no-store',
});
const titleOrder = [
  'commander',
  'spy',
  'pilot',
  'monitor',
  'prospector',
  'guard',
  'squad leader',
  'administrator',
  'drone',
];
const votingPowerIndex = {
  commander: 0.13,
  spy: 0.032,
  pilot: 0.018,
  monitor: 0.014,
  prospector: 0.013,
  guard: 0.01,
  'squad leader': 0.0086,
  administrator: 0.0061,
  drone: 0.0039,
};

const safeText = (value, fallback = 'Unknown') => {
  if (value === null || value === undefined || value === '') {
    return fallback;
  }
  return String(value);
};

const holderLabel = (holder) => {
  if (holder.voltUsername) {
    return holder.voltUsername;
  }
  if (holder.twitterHandle) {
    return `@${holder.twitterHandle}`;
  }
  if (holder.discordId) {
    const name = discordNameMap[holder.discordId];
    return name ? `Discord ${name}` : `Discord ${holder.discordId}`;
  }
  return holder.walletAddress;
};

const computeVotingPower = (tokens = []) => {
  return tokens.reduce((sum, token) => {
    const attrs = Array.isArray(token?.metadata?.attributes) ? token.metadata.attributes : [];
    const titleAttr = attrs.find((attr) => safeText(attr.trait_type, '').toLowerCase() === 'title');
    const titleValue = safeText(titleAttr?.value, '').toLowerCase().trim();
    const power = votingPowerIndex[titleValue] || 0;
    return sum + power;
  }, 0);
};

const getSortedHolders = (holders) => {
  const copy = [...holders];
  if (sortMode === 'count') {
    return copy.sort((a, b) => (b.tokens?.length || 0) - (a.tokens?.length || 0));
  }
  if (sortMode === 'power') {
    return copy.sort((a, b) => computeVotingPower(b.tokens) - computeVotingPower(a.tokens));
  }
  return copy.sort((a, b) => {
    const aLabel = holderLabel(a).toLowerCase();
    const bLabel = holderLabel(b).toLowerCase();
    return aLabel.localeCompare(bLabel);
  });
};

const createDiscordLink = (discordId) => {
  const link = document.createElement('a');
  link.href = `https://discord.com/users/${discordId}`;
  link.target = '_blank';
  link.rel = 'noopener noreferrer';
  const name = discordNameMap[discordId];
  link.textContent = name ? `Discord ${name}` : `Discord ${discordId}`;
  return link;
};

const resolveDiscordUsername = async (discordId) => {
  if (!discordId || discordNameMap[discordId]) return;
  try {
    const response = await voltRequest(`/api/discord-user/${encodeURIComponent(discordId)}`);
    if (!response.ok) return;
    const data = await response.json();
    if (hasVoltSession() && data?.username) {
      discordNameMap[discordId] = data.username;
    }
  } catch (error) {
    console.error('Error resolving Discord username:', error);
  }
};

const resolveDiscordNames = async (holders) => {
  const ids = [...new Set(holders.map((h) => h.discordId).filter(Boolean))];
  await Promise.all(ids.map((id) => resolveDiscordUsername(id)));
  if (!hasVoltSession()) return;
  renderHolderList(getSortedHolders(allHolders));
  if (activeIndex !== null && allHolders[activeIndex]) {
    renderHolderDetails(allHolders[activeIndex]);
  }
};

const createTwitterLink = (handle) => {
  const link = document.createElement('a');
  link.href = `https://x.com/${handle}`;
  link.target = '_blank';
  link.rel = 'noopener noreferrer';
  link.textContent = `X @${handle}`;
  return link;
};

const createVoltProfileLink = (username) => {
  const link = document.createElement('a');
  link.href = `https://volt.solarians.world/${encodeURIComponent(username)}`;
  link.target = '_blank';
  link.rel = 'noopener noreferrer';
  link.textContent = username;
  return link;
};

const renderHolderList = (holders) => {
  holderListEl.innerHTML = '';

  if (!holders.length) {
    holderListEl.innerHTML = '<div class="empty-state"><p>No verified holders found.</p></div>';
    return;
  }

  holders.forEach((holder, index) => {
    const card = document.createElement('div');
    card.className = 'holder-card';
    if (index === activeIndex) {
      card.classList.add('active');
    }

    const nameEl = document.createElement('div');
    nameEl.className = 'holder-name';
    if (!holder.voltUsername && !holder.twitterHandle && !holder.discordId && holder.walletAddress) {
      nameEl.classList.add('solana-address');
    }
    nameEl.textContent = holderLabel(holder);

    const metaEl = document.createElement('div');
    metaEl.className = 'holder-meta';
    const tokenCount = holder.tokens ? holder.tokens.length : 0;
    const powerTotal = computeVotingPower(holder.tokens || []);
    metaEl.textContent = `${tokenCount} Solarian${tokenCount === 1 ? '' : 's'} · Voting Power ${powerTotal.toFixed(4)}`;

    card.appendChild(nameEl);
    card.appendChild(metaEl);

    card.addEventListener('click', () => {
      activeIndex = index;
      renderHolderList(holders);
      renderHolderDetails(holder);

      if (detailsPanelEl && window.matchMedia('(max-width: 960px)').matches) {
        detailsPanelEl.scrollIntoView({ behavior: 'smooth', block: 'start' });
      }
    });

    holderListEl.appendChild(card);
  });
};

const renderAttributes = (attributes = []) => {
  if (!Array.isArray(attributes) || !attributes.length) {
    const empty = document.createElement('div');
    empty.className = 'token-attr';
    empty.textContent = 'No attributes';
    return [empty];
  }
  return attributes.map((attr) => {
    const pill = document.createElement('div');
    pill.className = 'token-attr';
    const label = attr.trait_type ? `${attr.trait_type}: ` : '';
    pill.textContent = `${label}${safeText(attr.value, 'N/A')}`;
    return pill;
  });
};

const renderHolderDetails = (holder) => {
  detailTitleEl.replaceChildren();
  detailTitleEl.classList.remove('solana-address');
  if (holder.voltUsername) {
    detailTitleEl.appendChild(createVoltProfileLink(holder.voltUsername));
  } else {
    detailTitleEl.textContent = holderLabel(holder);
    if (!holder.twitterHandle && !holder.discordId && holder.walletAddress) {
      detailTitleEl.classList.add('solana-address');
    }
  }
  detailSubtitleEl.textContent = `${holder.tokens?.length || 0} Solarian${holder.tokens?.length === 1 ? '' : 's'} in wallet`;

  detailBodyEl.innerHTML = '';

  const header = document.createElement('div');
  header.className = 'detail-header';

  const idsEl = document.createElement('div');
  idsEl.className = 'muted';
  if (holder.discordId) {
    idsEl.appendChild(createDiscordLink(holder.discordId));
  }
  if (holder.discordId && holder.twitterHandle) {
    const spacer = document.createElement('span');
    spacer.textContent = ' · ';
    idsEl.appendChild(spacer);
  }
  if (holder.twitterHandle) {
    idsEl.appendChild(createTwitterLink(holder.twitterHandle));
  }
  if (!holder.discordId && !holder.twitterHandle) {
    idsEl.textContent = 'No linked IDs';
  }

  header.appendChild(idsEl);
  const powerLine = document.createElement('div');
  powerLine.className = 'muted';
  const powerTotal = computeVotingPower(holder.tokens || []);
  powerLine.textContent = `Total Voting Power: ${powerTotal.toFixed(4)}`;
  header.appendChild(powerLine);
  detailBodyEl.appendChild(header);

  const tokensGrid = document.createElement('div');
  tokensGrid.className = 'tokens-grid';

  const tokens = Array.isArray(holder.tokens) ? holder.tokens : [];
  if (!tokens.length) {
    const empty = document.createElement('div');
    empty.className = 'empty-state';
    empty.textContent = 'No Solarians found in this wallet.';
    detailBodyEl.appendChild(empty);
    return;
  }

  const normalizeTitle = (value) => safeText(value, '').toLowerCase().trim();
  const grouped = {};
  tokens.forEach((token) => {
    const attrs = Array.isArray(token?.metadata?.attributes) ? token.metadata.attributes : [];
    const titleAttr = attrs.find((attr) => normalizeTitle(attr.trait_type) === 'title');
    const titleValue = normalizeTitle(titleAttr?.value) || 'unknown';
    if (!grouped[titleValue]) grouped[titleValue] = [];
    grouped[titleValue].push(token);
  });

  const orderedTitles = [
    ...titleOrder.filter((title) => grouped[title]?.length),
    ...Object.keys(grouped).filter((title) => !titleOrder.includes(title)),
  ];

  const summaryBar = document.createElement('div');
  summaryBar.className = 'title-summary-bar';
  orderedTitles.forEach((titleKey) => {
    const pill = document.createElement('div');
    pill.className = 'title-count-pill';
    const sectionPower = (grouped[titleKey] || []).length * (votingPowerIndex[titleKey] || 0);
    pill.textContent = `${titleKey} (${grouped[titleKey].length}) · ${sectionPower.toFixed(4)}`;
    summaryBar.appendChild(pill);
  });
  detailBodyEl.appendChild(summaryBar);

  orderedTitles.forEach((titleKey) => {
    const section = document.createElement('details');
    section.className = 'title-section';
    section.open = true;

    const summary = document.createElement('summary');
    summary.className = 'title-summary';
    const sectionPower = (grouped[titleKey] || []).length * (votingPowerIndex[titleKey] || 0);
    summary.textContent = `${titleKey} (${grouped[titleKey].length}) · Voting Power ${sectionPower.toFixed(4)}`;
    section.appendChild(summary);

    const sectionGrid = document.createElement('div');
    sectionGrid.className = 'tokens-grid';

    grouped[titleKey].forEach((token) => {
      const card = document.createElement('div');
      card.className = 'token-card';

      const image = document.createElement('img');
      image.className = 'token-image';
      image.alt = safeText(token?.metadata?.name, 'Solarian');
      if (token?.metadata?.image) {
        image.src = token.metadata.image;
      }

      const meta = document.createElement('div');
      meta.className = 'token-meta';

      const name = document.createElement('div');
      name.className = 'token-title';
      name.textContent = safeText(token?.metadata?.name, 'Solarian');

      const symbol = document.createElement('div');
      symbol.className = 'holder-meta';
      symbol.textContent = safeText(token?.metadata?.symbol, 'SLR');

      const mint = document.createElement('div');
      mint.className = 'token-mint';
      mint.textContent = safeText(token?.mint, 'Unknown mint');

      meta.appendChild(name);
      meta.appendChild(symbol);
      meta.appendChild(mint);

      const attrs = document.createElement('div');
      attrs.className = 'token-attrs';
      renderAttributes(token?.metadata?.attributes).forEach((pill) => attrs.appendChild(pill));

      card.appendChild(image);
      card.appendChild(meta);
      card.appendChild(attrs);

      sectionGrid.appendChild(card);
    });

    section.appendChild(sectionGrid);
    detailBodyEl.appendChild(section);
  });
};

const applySearch = () => {
  const query = holderSearchEl.value.trim().toLowerCase();
  const filtered = allHolders.filter((holder) => {
    const searchSpace = [holder.voltUsername, holder.twitterHandle, holder.discordId, holder.walletAddress]
      .filter(Boolean)
      .join(' ')
      .toLowerCase();
    return searchSpace.includes(query);
  });
  activeIndex = null;
  renderHolderList(getSortedHolders(filtered));

  if (!filtered.length) {
    detailTitleEl.textContent = 'No matches';
    detailSubtitleEl.textContent = 'Try a different search.';
    detailBodyEl.innerHTML = '<div class="empty-state"><p>No holders match your search.</p></div>';
  }
};

const loadHolders = async () => {
  if (!hasVoltSession()) {
    showLogin('Sign in to your Volt account to view verified holders.');
    return;
  }
  try {
    const response = await voltRequest('/api/verified-holders');
    if (response.status === 401 || response.status === 403) {
      showLogin('Sign in to your Volt account to view verified holders.');
      return;
    }
    if (!response.ok) {
      throw new Error('Failed to load holders');
    }
    const data = await response.json();
    if (!hasVoltSession()) return;
    allHolders = Array.isArray(data) ? data : [];
    holderCountEl.textContent = `${allHolders.length} verified holder${allHolders.length === 1 ? '' : 's'}`;
    renderHolderList(getSortedHolders(allHolders));
    holderLoginEl.hidden = true;
    holderDashboardEl.hidden = false;
    resolveDiscordNames(allHolders);
  } catch (error) {
    showLogin('Unable to load verified holders. Please try again later.');
    console.error(error);
  }
};

holderSearchEl.addEventListener('input', applySearch);
holderSortEl.addEventListener('change', () => {
  sortMode = holderSortEl.value;
  applySearch();
});

window.addEventListener('storage', (event) => {
  if (event.key === 'token' || event.key === null) {
    showLogin('Checking your Volt session…');
    window.location.reload();
  }
});

window.addEventListener('pageshow', (event) => {
  if (event.persisted) {
    showLogin('Checking your Volt session…');
    window.location.reload();
  }
});

loadHolders();

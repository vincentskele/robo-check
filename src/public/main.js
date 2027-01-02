document.addEventListener("DOMContentLoaded", function () {
    console.log("✅ DOM fully loaded. Initializing script...");

    const verificationForm = document.getElementById('verificationForm');
    const resultBox = document.getElementById('verificationResult');
    const discordInput = document.getElementById('discordId');
    const twitterInput = document.getElementById('twitterHandle');
    const walletInput = document.getElementById('walletAddress');
    const walletSelect = document.getElementById('walletSelect');
    const linkedWalletsPanel = document.getElementById('linkedWalletsPanel');
    const walletList = document.getElementById('walletList');
    const accountSummaryText = document.getElementById('accountSummaryText');
    const addAnotherWalletButton = document.getElementById('addAnotherWalletButton');
    const confirmOverlay = document.getElementById('confirmOverlay');
    const confirmMessage = document.getElementById('confirmMessage');
    const confirmProceedButton = document.getElementById('confirmProceedButton');
    const confirmCancelButton = document.getElementById('confirmCancelButton');
    const addWalletOverlay = document.getElementById('addWalletOverlay');
    const addWalletAddressInput = document.getElementById('addWalletAddressInput');
    const addWalletSelect = document.getElementById('addWalletSelect');
    const addWalletResult = document.getElementById('addWalletResult');
    const addWalletSubmitButton = document.getElementById('addWalletSubmitButton');
    const addWalletCloseButton = document.getElementById('addWalletCloseButton');
    const verificationDialog = document.getElementById('verificationDialog');
    const verificationIcon = document.getElementById('verificationIcon');
    const verificationTitle = document.getElementById('verificationTitle');
    const verificationMessage = document.getElementById('verificationMessage');
    const verificationPayment = document.getElementById('verificationPayment');
    const verificationCloseButton = document.getElementById('verificationCloseButton');

    if (!verificationForm) {
        console.error("❌ Error: 'verificationForm' element not found in the DOM!");
        return;
    }

    let accountToken = "";
    let linkedAccount = null;
    let confirmHandler = null;
    const pendingVerifications = new Map();
    let activeVerification = null;
    let creatingVerification = false;
    let checkingVerification = false;
    let nextWalletRefreshAt = 0;

    const discordIdPattern = /^\d{17,20}$/;
    const twitterPattern = /^[A-Za-z0-9_]{1,15}$/;
    const solanaAddressPattern = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;

    function setResult(html) {
        resultBox.innerHTML = html;
        resultBox.classList.toggle('hidden', !html);
    }

    function escapeHtml(value) {
        return String(value).replace(/[&<>"']/g, (character) => ({
            '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
        })[character]);
    }

    function setPanelVisibility(isVisible) {
        if (!linkedWalletsPanel) return;
        linkedWalletsPanel.classList.toggle('hidden', !isVisible);
    }

    function getAccountHeaders() {
        return accountToken
            ? {
                'Content-Type': 'application/json',
                Authorization: `Bearer ${accountToken}`,
            }
            : { 'Content-Type': 'application/json' };
    }

    function getSortedWallets(account) {
        const wallets = Array.isArray(account?.wallets) ? [...account.wallets] : [];
        return wallets.sort((left, right) => {
            if (Boolean(left?.isPrimary) !== Boolean(right?.isPrimary)) {
                return left?.isPrimary ? -1 : 1;
            }
            return String(left?.walletAddress || '').localeCompare(String(right?.walletAddress || ''));
        });
    }

    function populateWalletSelect(selectEl, wallets, preferredValue = '') {
        if (!selectEl) return;
        const sortedWallets = getSortedWallets({ wallets });
        selectEl.innerHTML = '<option value="">Custom wallet</option>';
        sortedWallets.forEach((wallet) => {
            const option = document.createElement('option');
            option.value = wallet.walletAddress;
            option.textContent = wallet.isPrimary
                ? `Primary: ${wallet.walletAddress}`
                : `Linked: ${wallet.walletAddress}`;
            selectEl.appendChild(option);
        });
        selectEl.classList.toggle('hidden', sortedWallets.length === 0);
        selectEl.value = preferredValue && sortedWallets.some((wallet) => wallet.walletAddress === preferredValue)
            ? preferredValue
            : '';
    }

    function applyWalletSelection(selectEl, inputEl, hintValue = '') {
        if (!selectEl || !inputEl) return;
        const selectedWallet = String(selectEl.value || '').trim();
        if (selectedWallet) {
            inputEl.value = selectedWallet;
            inputEl.readOnly = true;
        } else {
            inputEl.readOnly = false;
            if (hintValue === 'clear') {
                inputEl.value = '';
            }
        }
    }

    function formatSol(lamports) {
        const digits = lamports.padStart(10, '0');
        return (digits.slice(0, -9) + '.' + digits.slice(-9)).replace(/\.?0+$/, '');
    }

    function showPaymentInstructions(element, amount, recipient, message) {
        const address = document.createElement('span');
        address.className = 'solana-address';
        address.textContent = recipient;
        element.replaceChildren(
            `Send exactly ${formatSol(amount)} SOL in one transfer from any linked wallet to`,
            address,
            message,
        );
    }

    function feeBreakdown(fee) {
        const lines = [];
        if (fee.breakdown) {
            const { salePriceLamports, basisPoints, expectedLamports, netCreditLamports } = fee.breakdown;
            lines.push(
                `Last sale price: ${formatSol(salePriceLamports)} SOL`,
                `${basisPoints / 100}% royalties: ${formatSol(expectedLamports)} SOL`,
                `Already paid: ${formatSol(netCreditLamports)} SOL`,
            );
        }
        lines.push(`Due: ${formatSol(fee.amount)} SOL`);
        const breakdown = document.createElement('p');
        breakdown.style.whiteSpace = 'pre-line';
        breakdown.textContent = lines.join('\n');
        return breakdown;
    }

    function renderWalletSolarians(details, solarians, lookupId) {
        const summary = details.querySelector('summary');
        const content = details.querySelector('.wallet-solarians-content');
        const scanned = Array.isArray(solarians);
        const count = scanned ? solarians.length : 0;
        summary.textContent = scanned
            ? `${count} Solarian${count === 1 ? '' : 's'} detected`
            : 'Checking for Solarians…';
        details.classList.toggle('has-solarians', count > 0);
        content.replaceChildren();
        if (!count) {
            content.textContent = scanned ? 'No Solarians detected in this wallet.' : 'Waiting for the holder scan to complete.';
            return;
        }

        const grid = document.createElement('div');
        grid.className = 'wallet-solarians-grid';
        for (const solarian of solarians) {
            const token = document.createElement('a');
            token.className = 'wallet-solarian';
            token.href = `https://explorer.solana.com/address/${encodeURIComponent(solarian.mint)}`;
            token.target = '_blank';
            token.rel = 'noopener noreferrer';
            token.title = `View ${solarian.name || solarian.mint} on Solana Explorer`;

            if (solarian.image) {
                const image = document.createElement('img');
                image.src = solarian.image;
                image.alt = '';
                image.loading = 'lazy';
                image.addEventListener('error', () => image.remove(), { once: true });
                token.appendChild(image);
            }
            const name = document.createElement('span');
            name.className = 'wallet-solarian-name';
            name.textContent = solarian.name || 'Solarian';
            token.appendChild(name);
            if (solarian.title) {
                const title = document.createElement('span');
                title.className = 'wallet-solarian-title';
                title.textContent = solarian.title;
                token.appendChild(title);
            }
            const card = document.createElement('div');
            card.className = 'solarian-card';
            card.appendChild(token);
            const status = document.createElement('span');
            status.className = 'fee-status';
            status.setAttribute('role', 'status');
            const fee = solarian.fees;
            status.textContent = ({
                paid: 'Fees paid', unpaid: 'Fees unpaid', checking: 'Checking fees…',
                review: 'Fees need review', pending: 'Awaiting payment',
            })[fee?.status] || 'Checking fees…';
            card.appendChild(status);
            if (fee?.status === 'unpaid') {
                const button = document.createElement('button');
                button.type = 'button';
                button.textContent = 'Pay fees';
                button.onclick = async () => {
                    button.disabled = true;
                    try {
                        const endpoint = lookupId ? '/api/fees/pay/' : '/api/account/fees/';
                        const response = await fetch(endpoint + encodeURIComponent(solarian.mint), lookupId ? {
                            method: 'POST', headers: { 'Content-Type': 'application/json' },
                            body: JSON.stringify({ discordId: lookupId }),
                        } : {
                            method: 'POST', headers: { Authorization: `Bearer ${accountToken}` },
                        });
                        const result = await response.json();
                        if (!response.ok) throw new Error(result.error);
                        solarian.fees = result;
                        renderWalletSolarians(details, solarians, lookupId);
                    } catch (error) {
                        status.textContent = error.message;
                        button.disabled = false;
                    }
                };
                card.appendChild(button);
            } else if (fee?.status === 'pending') {
                if (fee.breakdown) card.appendChild(feeBreakdown(fee));
                if (walletList.querySelector('.pay-all[data-active]')) {
                    grid.appendChild(card);
                    continue;
                }
                const instructions = document.createElement('p');
                showPaymentInstructions(instructions, fee.amount, fee.recipient,
                    'Roles update automatically after confirmation.');
                const copy = document.createElement('button');
                copy.type = 'button';
                copy.textContent = 'Copy address';
                copy.onclick = async () => {
                    try {
                        await navigator.clipboard.writeText(fee.recipient);
                        copy.textContent = 'Copied';
                    } catch {
                        copy.textContent = 'Select address above';
                    }
                };
                card.append(instructions, copy);
            }
            grid.appendChild(card);
        }
        content.appendChild(grid);
    }

    let lookupTimer;
    let lookupVersion = 0;
    let lastResults = '';

    async function checkFees(discordId, version) {
        try {
            const response = await fetch('/api/fees/lookup', {
                method: 'POST', headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ discordId }),
            });
            if (version !== lookupVersion) return;
            if (response.status === 404) {
                lastResults = '';
                walletList.replaceChildren();
                setPanelVisibility(false);
                return;
            }
            if (!response.ok) throw new Error('Fee lookup failed.');
            const result = await response.json();
            if (version !== lookupVersion) return;
            const snapshot = JSON.stringify(result.wallets);
            if (snapshot !== lastResults) {
                lastResults = snapshot;
                renderWalletList(result, discordId);
                setPanelVisibility(true);
            }
        } catch {
            if (version !== lookupVersion) return;
            if (!lastResults) setPanelVisibility(false);
        }
        lookupTimer = setTimeout(() => checkFees(discordId, version), 15000);
    }

    function updateFeeLookup() {
        if (linkedAccount && accountToken) return;
        clearTimeout(lookupTimer);
        const version = ++lookupVersion;
        lastResults = '';
        walletList.replaceChildren();
        setPanelVisibility(false);
        const discordId = discordInput.value.trim();
        if (!discordIdPattern.test(discordId)) return;
        lookupTimer = setTimeout(() => checkFees(discordId, version), 350);
    }

    discordInput.addEventListener('input', updateFeeLookup);

    function renderPayAll(wallets, lookupId) {
        const due = wallets.flatMap(wallet => wallet.solarians || [])
            .filter(token => ['unpaid', 'pending'].includes(token.fees?.status));
        const previous = walletList.querySelector('.pay-all');
        const recipient = due[0]?.fees.recipient;
        if (due.length < 2 || due.some(token => token.fees.recipient !== recipient)) {
            previous?.remove();
            return;
        }
        const amount = String(due.reduce((sum, token) => sum + BigInt(token.fees.amount), 0n));
        const quote = { count: due.length, amount, recipient };
        const key = JSON.stringify([quote, due.map(token => [token.mint, token.fees.amount, token.fees.breakdown]), lookupId]);
        if (previous?.dataset.quote === key) return;
        previous?.remove();
        const panel = document.createElement('div');
        panel.className = 'wallet-card pay-all';
        panel.dataset.quote = key;
        const button = document.createElement('button');
        button.type = 'button';
        button.textContent = `Pay All · ${due.length} Solarians · ${formatSol(amount)} SOL`;
        const instructions = document.createElement('p');
        instructions.setAttribute('role', 'status');
        const details = document.createElement('details');
        details.open = true;
        const summary = document.createElement('summary');
        summary.textContent = `Fee breakdown · ${formatSol(amount)} SOL total`;
        details.appendChild(summary);
        for (const token of due) {
            const row = document.createElement('div');
            const name = document.createElement('strong');
            name.textContent = token.name || token.mint;
            row.append(name, feeBreakdown(token.fees));
            details.appendChild(row);
        }
        panel.append(button, instructions, details);
        walletList.prepend(panel);
        button.onclick = async () => {
            button.disabled = true;
            try {
                const response = await fetch(lookupId ? '/api/fees/pay/all' : '/api/account/fees/all', {
                    method: 'POST',
                    headers: {
                        'Content-Type': 'application/json',
                        ...(!lookupId && { Authorization: `Bearer ${accountToken}` }),
                    },
                    body: JSON.stringify({ ...quote, discordId: lookupId }),
                });
                const result = await response.json();
                if (!response.ok) throw new Error(result.error);
                if (!panel.isConnected) return;
                panel.dataset.active = 'true';
                for (const token of due) token.fees.status = 'pending';
                renderWalletList({ wallets }, lookupId);
                showPaymentInstructions(instructions, result.amount, result.recipient,
                    `This covers all ${result.count} fees. Roles update after confirmation.`);
                button.textContent = 'Copy address';
                button.disabled = false;
                button.onclick = async () => {
                    try {
                        await navigator.clipboard.writeText(result.recipient);
                        button.textContent = 'Copied';
                    } catch {
                        button.textContent = 'Select address below';
                    }
                };
            } catch (error) {
                instructions.textContent = error.message;
                button.disabled = false;
            }
        };
    }

    function refreshWalletSolarians(account) {
        const scannedWallets = new Map((account.wallets || []).map(wallet => [wallet.walletAddress, wallet]));
        const currentWallets = new Map((linkedAccount?.wallets || []).map(wallet => [wallet.walletAddress, wallet]));
        for (const card of walletList.querySelectorAll('[data-wallet-address]')) {
            const current = currentWallets.get(card.dataset.walletAddress);
            const scanned = scannedWallets.get(card.dataset.walletAddress);
            if (!current || !scanned || current.verifiedAt !== scanned.verifiedAt ||
                JSON.stringify(current.solarians) === JSON.stringify(scanned.solarians)) continue;
            current.solarians = scanned.solarians;
            renderWalletSolarians(card.querySelector('.wallet-solarians'), scanned.solarians);
        }
        const active = walletList.querySelector('.pay-all[data-active]');
        renderPayAll(linkedAccount.wallets);
        if (active && !active.isConnected) renderWalletList(linkedAccount);
    }

    function renderWalletList(account, lookupId) {
        if (!walletList) return;

        const wallets = Array.isArray(account?.wallets) ? account.wallets : [];
        accountSummaryText.classList.toggle('hidden', Boolean(lookupId));
        addAnotherWalletButton.classList.toggle('hidden', Boolean(lookupId));
        if (!wallets.length) {
            walletList.innerHTML = `<div class="wallet-card empty-wallet-card">No linked wallets yet. Verify one below to get started.</div>`;
            return;
        }

        const firstRender = !walletList.children.length;
        const expandedWallets = new Set([...walletList.querySelectorAll('.wallet-solarians[open]')]
            .map(details => details.closest('.wallet-card').dataset.walletAddress));
        for (const card of walletList.querySelectorAll('[data-wallet-address]')) card.remove();
        walletList.querySelector('.empty-wallet-card')?.remove();
        renderPayAll(wallets, lookupId);
        wallets.forEach((wallet, index) => {
            const card = document.createElement('div');
            card.className = 'wallet-card';
            const key = lookupId ? String(index) : wallet.walletAddress;
            card.dataset.walletAddress = key;
            card.innerHTML = `
                <div class="wallet-card-header">
                    <div>
                        <div class="wallet-card-title">${wallet.isPrimary ? 'Primary Wallet' : 'Linked Wallet'}</div>
                        <div class="wallet-address solana-address"></div>
                    </div>
                </div>
                <details class="wallet-solarians">
                    <summary aria-live="polite"></summary>
                    <div class="wallet-solarians-content"></div>
                </details>
                <div class="wallet-card-actions"></div>
            `;
            if (lookupId) {
                card.querySelector('.wallet-card-title').textContent = `Wallet ${index + 1}`;
                card.querySelector('.wallet-address').remove();
                card.querySelector('.wallet-card-actions').remove();
            } else {
                card.querySelector('.wallet-address').textContent = wallet.walletAddress;
            }
            const details = card.querySelector('.wallet-solarians');
            details.open = expandedWallets.has(key) || Boolean(lookupId && firstRender && wallet.solarians?.length);
            renderWalletSolarians(details, wallet.solarians, lookupId);
            if (lookupId) {
                walletList.appendChild(card);
                return;
            }

            const actions = card.querySelector('.wallet-card-actions');
            if (actions && !wallet.isPrimary) {
                const primaryButton = document.createElement('button');
                primaryButton.type = 'button';
                primaryButton.className = 'secondary-button compact-button';
                primaryButton.textContent = 'Set Primary Wallet';
                primaryButton.addEventListener('click', async () => {
                    try {
                        primaryButton.disabled = true;
                        const response = await fetch('/api/account/primary-wallet', {
                            method: 'PUT',
                            headers: getAccountHeaders(),
                            body: JSON.stringify({ walletAddress: wallet.walletAddress }),
                        });
                        const payload = await response.json();
                        if (!response.ok) throw new Error(payload.error || 'Failed to update primary wallet.');
                        linkedAccount = payload.account;
                        hydrateAccountUi(linkedAccount);
                        setResult('<p>✅ Primary wallet updated.</p>');
                    } catch (error) {
                        setResult(`<p>❌ ${escapeHtml(error.message)}</p>`);
                    } finally {
                        primaryButton.disabled = false;
                    }
                });
                actions.appendChild(primaryButton);
            }

            const unlinkButton = document.createElement('button');
            unlinkButton.type = 'button';
            unlinkButton.className = 'danger-button compact-button';
            unlinkButton.textContent = 'Unlink Wallet';
            unlinkButton.addEventListener('click', () => {
                openConfirmation(
                    `Unlink wallet ${wallet.walletAddress}?`,
                    async () => {
                        try {
                            unlinkButton.disabled = true;
                            const response = await fetch(`/api/account/wallet/${encodeURIComponent(wallet.walletAddress)}`, {
                                method: 'DELETE',
                                headers: getAccountHeaders(),
                            });
                            const payload = await response.json();
                            if (!response.ok) throw new Error(payload.error || 'Failed to unlink wallet.');
                            linkedAccount = payload.account;
                            hydrateAccountUi(linkedAccount);
                            setResult('<p>✅ Wallet unlinked.</p>');
                        } catch (error) {
                            setResult(`<p>❌ ${escapeHtml(error.message)}</p>`);
                        } finally {
                            unlinkButton.disabled = false;
                        }
                    }
                );
            });
            actions.appendChild(unlinkButton);
            walletList.appendChild(card);
        });
    }

    function hydrateAccountUi(account) {
        clearTimeout(lookupTimer);
        ++lookupVersion;
        linkedAccount = account;
        setPanelVisibility(Boolean(accountToken));

        const walletCount = Array.isArray(account?.wallets) ? account.wallets.length : 0;
        if (accountSummaryText) {
            accountSummaryText.textContent = walletCount
                ? `Discord connected. ${walletCount} wallet${walletCount === 1 ? '' : 's'} linked. Pick a primary wallet for Volt and redemption flows.`
                : 'Discord connected. No linked wallets yet. Add one below to start verification.';
        }

        if (twitterInput && !twitterInput.value) {
            twitterInput.value = account?.twitterHandle || '';
        }
        if (discordInput && account?.discordId) {
            discordInput.value = account.discordId;
        }
        if (walletInput) {
            walletInput.value = '';
            walletInput.readOnly = false;
        }
        populateWalletSelect(walletSelect, account?.wallets || [], account?.primaryWalletAddress || account?.walletAddress || '');
        applyWalletSelection(walletSelect, walletInput);

        renderWalletList(account);
    }

    function openConfirmation(message, onConfirm) {
        if (!confirmOverlay || !confirmMessage || !confirmProceedButton) return;
        confirmMessage.textContent = message;
        confirmMessage.classList.add('solana-address');
        confirmHandler = async () => {
            closeConfirmation();
            await onConfirm();
        };
        confirmOverlay.classList.remove('hidden');
        confirmOverlay.setAttribute('aria-hidden', 'false');
    }

    function closeConfirmation() {
        if (!confirmOverlay) return;
        confirmOverlay.classList.add('hidden');
        confirmOverlay.setAttribute('aria-hidden', 'true');
        confirmMessage?.classList.remove('solana-address');
        confirmHandler = null;
    }

    function setAddWalletResult(html = '') {
        if (!addWalletResult) return;
        addWalletResult.innerHTML = html;
        addWalletResult.classList.toggle('hidden', !html);
    }

    function showVerificationStatus(state, title, message, payment = '') {
        verificationIcon.className = `verification-icon ${state}`;
        verificationIcon.textContent = state === 'success' ? '✓' : state === 'error' ? '!' : '';
        verificationTitle.textContent = title;
        verificationMessage.textContent = message;
        verificationPayment.innerHTML = payment;
        verificationPayment.classList.toggle('hidden', !payment);
        verificationCloseButton.disabled = creatingVerification;
        verificationCloseButton.textContent = state === 'success' ? 'Done' : 'Close';
        if (!verificationDialog.open) verificationDialog.showModal();
        if (!creatingVerification) verificationCloseButton.focus();
    }

    function openAddWalletModal() {
        if (!addWalletOverlay) return;
        setAddWalletResult('');
        if (addWalletAddressInput) {
            addWalletAddressInput.value = '';
            addWalletAddressInput.readOnly = false;
        }
        populateWalletSelect(addWalletSelect, linkedAccount?.wallets || [], '');
        addWalletOverlay.classList.remove('hidden');
        addWalletOverlay.setAttribute('aria-hidden', 'false');
        addWalletAddressInput?.focus();
    }

    function closeAddWalletModal() {
        if (!addWalletOverlay) return;
        addWalletOverlay.classList.add('hidden');
        addWalletOverlay.setAttribute('aria-hidden', 'true');
        setAddWalletResult('');
    }

    async function submitAdditionalWalletVerification() {
        const discordId = String(discordInput?.value || linkedAccount?.discordId || '').trim();
        const twitterHandle = String(linkedAccount?.twitterHandle || twitterInput?.value || '').trim().replace(/^@+/, '');
        const walletAddress = String(addWalletAddressInput?.value || '').trim();

        if (!discordIdPattern.test(discordId)) {
            setAddWalletResult('<p>❌ Please link your Discord account first.</p>');
            return;
        }

        if (twitterHandle && !twitterPattern.test(twitterHandle)) {
            setAddWalletResult('<p>❌ Your current X username is invalid. Update it in your Volt profile first.</p>');
            return;
        }

        if (!solanaAddressPattern.test(walletAddress)) {
            setAddWalletResult('<p>❌ Invalid Solana wallet address.</p>');
            return;
        }

        closeAddWalletModal();
        await createVerification(discordId, twitterHandle, walletAddress);
    }

    async function createVerification(discordId, twitterHandle, walletAddress) {
        if (creatingVerification) return;
        activeVerification = null;
        creatingVerification = true;
        setResult('');
        showVerificationStatus('loading', 'Creating verification', 'Preparing your wallet verification request…');
        try {
            const response = await fetch('/payment-request', {
                method: 'POST',
                headers: getAccountHeaders(),
                body: JSON.stringify({ discordId, twitterHandle, walletAddress })
            });

            const payload = await response.json();
            if (!response.ok) {
                throw new Error(payload.error || response.statusText || 'Failed to generate verification.');
            }

            const displayAddress = payload.receivingAddress;
            activeVerification = { walletAddress, expiresAt: Number(payload.expiresAt) };
            pendingVerifications.set(walletAddress, activeVerification);
            creatingVerification = false;
            showVerificationStatus('loading', 'Waiting for payment', 'Send the exact amount below from the wallet you are linking. We’ll confirm it automatically.', `
                <dl>
                    <dt>Amount to send</dt>
                    <dd class="verification-amount">${escapeHtml(payload.amount)} SOL</dd>
                    <dt>Send to wallet</dt>
                    <dd class="solana-address">${escapeHtml(displayAddress)}</dd>
                    ${displayAddress !== walletAddress ? `<dt>Send from wallet</dt><dd class="solana-address">${escapeHtml(walletAddress)}</dd>` : ''}
                    <dt>Expires at</dt>
                    <dd>${escapeHtml(new Date(payload.expiresAt).toLocaleString())}</dd>
                </dl>
                ${displayAddress === walletAddress ? '<p>Send the SOL to your own wallet. You only pay the network transaction fee.</p>' : ''}
            `);
        } catch (error) {
            creatingVerification = false;
            showVerificationStatus('error', 'Verification failed', error.message);
        }
    }

    async function loadAccount(hydrate = true) {
        if (!accountToken) {
            updateFeeLookup();
            setPanelVisibility(false);
            return;
        }

        try {
            const response = await fetch('/api/account', {
                headers: { Authorization: `Bearer ${accountToken}` },
                cache: 'no-store',
            });
            const account = await response.json();
            if (!response.ok) {
                if (response.status === 401) {
                    accountToken = '';
                    linkedAccount = null;
                    updateFeeLookup();
                    window.localStorage.removeItem('roboCheckAccountToken');
                }
                throw new Error(account.error || 'Failed to load linked wallets.');
            }
            if (hydrate) hydrateAccountUi(account);
            return account;
        } catch (error) {
            console.error('❌ Error loading account:', error);
            if (hydrate || !accountToken) {
                setResult(`<p>❌ ${escapeHtml(error.message)}</p>`);
                setPanelVisibility(false);
            }
        }
    }

    const discordLinkButton = document.getElementById('discordLinkButton');
    if (discordLinkButton) {
        discordLinkButton.addEventListener('click', () => {
            window.location.href = '/auth/discord';
        });
    }

    confirmProceedButton?.addEventListener('click', async () => {
        if (confirmHandler) await confirmHandler();
    });
    confirmCancelButton?.addEventListener('click', closeConfirmation);
    confirmOverlay?.addEventListener('click', (event) => {
        if (event.target === confirmOverlay) closeConfirmation();
    });

    addAnotherWalletButton?.addEventListener('click', () => {
        openAddWalletModal();
    });
    walletSelect?.addEventListener('change', () => {
        applyWalletSelection(walletSelect, walletInput, 'clear');
    });
    addWalletSelect?.addEventListener('change', () => {
        applyWalletSelection(addWalletSelect, addWalletAddressInput, 'clear');
    });
    addWalletSubmitButton?.addEventListener('click', submitAdditionalWalletVerification);
    addWalletCloseButton?.addEventListener('click', closeAddWalletModal);
    addWalletOverlay?.addEventListener('click', (event) => {
        if (event.target === addWalletOverlay) closeAddWalletModal();
    });
    verificationCloseButton.addEventListener('click', () => verificationDialog.close());
    verificationDialog.addEventListener('cancel', (event) => {
        if (creatingVerification) event.preventDefault();
    });
    verificationDialog.addEventListener('close', () => {
        if (activeVerification && pendingVerifications.has(activeVerification.walletAddress)) {
            setResult('<p>Waiting for payment. Generate verification again to view your payment instructions.</p>');
        }
    });

    const urlParams = new URLSearchParams(window.location.search);
    const linkedDiscordId = urlParams.get('discordId');
    const linkedAccountToken = urlParams.get('accountToken');
    if (linkedDiscordId && discordInput) {
        discordInput.value = linkedDiscordId;
    }
    if (linkedAccountToken) {
        accountToken = linkedAccountToken;
        window.localStorage.setItem('roboCheckAccountToken', linkedAccountToken);
    } else {
        accountToken = window.localStorage.getItem('roboCheckAccountToken') || '';
    }
    if (linkedDiscordId || linkedAccountToken) {
        setResult('<p>✅ Discord account linked.</p>');
        const cleanUrl = new URL(window.location.href);
        cleanUrl.searchParams.delete('discordId');
        cleanUrl.searchParams.delete('accountToken');
        window.history.replaceState({}, document.title, cleanUrl.pathname + cleanUrl.search);
    }

    loadAccount();

    verificationForm.addEventListener('submit', async function(e) {
        e.preventDefault();

        const submitButton = this.querySelector("button[type='submit']");
        submitButton.disabled = true;

        const discordId = String(discordInput?.value || '').trim();
        let twitterHandle = String(twitterInput?.value || '').trim().replace(/^@+/, '');
        const walletAddress = String(walletInput?.value || '').trim();

        if (!accountToken) {
            setResult('<p>❌ Connect your Discord account before creating a verification request.</p>');
            submitButton.disabled = false;
            return;
        }

        if (!discordIdPattern.test(discordId)) {
            setResult(`<p>❌ Invalid Discord ID. Must be 17-20 digits.</p>`);
            submitButton.disabled = false;
            return;
        }

        if (twitterHandle && !twitterPattern.test(twitterHandle)) {
            setResult(`<p>❌ Invalid X Username. Only letters, numbers, and underscores allowed (max 15 chars).</p>`);
            submitButton.disabled = false;
            return;
        }

        if (!solanaAddressPattern.test(walletAddress)) {
            setResult(`<p>❌ Invalid Solana Wallet Address. Must be 32-44 characters long and base58 encoded.</p>`);
            submitButton.disabled = false;
            return;
        }

        if (!twitterHandle && linkedAccount?.twitterHandle) {
            twitterHandle = linkedAccount.twitterHandle;
        }

        await createVerification(discordId, twitterHandle, walletAddress);
        submitButton.disabled = false;
    });

    setInterval(async () => {
        const refreshWallets = accountToken && linkedAccount?.wallets?.length && Date.now() >= nextWalletRefreshAt;
        if (checkingVerification || (!pendingVerifications.size && !refreshWallets)) return;
        const requests = [...pendingVerifications.values()];
        checkingVerification = true;
        try {
            const account = await loadAccount(false);
            if (!accountToken) {
                pendingVerifications.clear();
                activeVerification = null;
                if (requests.length) showVerificationStatus('error', 'Discord connection expired', 'Reconnect Discord to check your verification.');
                return;
            }
            if (!account) return;
            const wallets = Array.isArray(account.wallets) ? account.wallets : [];
            nextWalletRefreshAt = Date.now() + (wallets.some(wallet => !Array.isArray(wallet.solarians)) ? 3000 : 15000);
            const currentRequests = requests.filter(request => pendingVerifications.get(request.walletAddress) === request);
            const confirmed = currentRequests.filter(request => wallets.some(wallet => wallet.walletAddress === request.walletAddress && wallet.verifiedAt));
            if (confirmed.length) hydrateAccountUi(account);
            else refreshWalletSolarians(account);

            for (const request of currentRequests) {
                const linked = confirmed.includes(request);
                if (!linked && Date.now() < request.expiresAt) continue;
                pendingVerifications.delete(request.walletAddress);
                const showDialog = request === activeVerification || (!verificationDialog.open && !creatingVerification);
                if (request === activeVerification) activeVerification = null;
                if (linked) {
                    setResult(`<p>✓ Wallet linked successfully.</p><p class="solana-address">${escapeHtml(request.walletAddress)}</p>`);
                    if (showDialog) showVerificationStatus('success', 'Wallet linked!', 'Your wallet is now linked to your Discord account. Discord roles update automatically for Solarians with paid fees.',
                        `<p class="solana-address">${escapeHtml(request.walletAddress)}</p>`);
                } else {
                    setResult('<p>Verification expired. Generate a new verification to try again.</p>');
                    if (showDialog) showVerificationStatus('error', 'Verification expired', 'Generate a new verification to try again.');
                }
            }
        } finally {
            checkingVerification = false;
        }
    }, 3000);
});

// ==UserScript==
// @name         妙妙屋 - 一键更新全部规则集 (4路并发 + 弹窗提示)
// @namespace    http://tampermonkey.net/
// @version      1.3
// @description  在「检测可用性」旁添加「更新全部规则」按钮，4路并发刷新，「已抓取」后附带名称并弹出「已更新 AI.list」提示条
// @author       Gemini
// @match        https://miaomiaowu.leosam.top/rule-providers*
// @match        *://*/rule-providers*
// @grant        none
// @run-at       document-idle
// ==/UserScript==

(function () {
    'use strict';

    const CONCURRENCY = 4;          // 并发数：4 路
    const TASK_STAGGER_MS = 150;    // 同一波启动错峰（毫秒）
    const TOAST_DURATION_MS = 2800; // 弹出提示条停留时间（毫秒）

    let isUpdating = false;
    let shouldStop = false;
    const notifiedRules = new Set();

    const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

    /**
     * 获取或创建右下角提示条容器
     */
    function getToastContainer() {
        let container = document.getElementById('mmw-toast-container');
        if (!container) {
            container = document.createElement('div');
            container.id = 'mmw-toast-container';
            Object.assign(container.style, {
                position: 'fixed',
                right: '20px',
                bottom: '20px',
                zIndex: '99999',
                display: 'flex',
                flexDirection: 'column',
                gap: '8px',
                pointerEvents: 'none',
                maxWidth: '320px'
            });
            document.body.appendChild(container);
        }
        return container;
    }

    /**
     * 弹出提示条，例如：已更新 AI.list
     */
    function showUpdatedToast(ruleName) {
        if (!ruleName) return;
        const container = getToastContainer();

        const toast = document.createElement('div');
        toast.textContent = `已更新 ${ruleName}`;
        Object.assign(toast.style, {
            backgroundColor: '#111827',
            color: '#f9fafb',
            border: '1px solid rgba(16, 185, 129, 0.5)',
            borderLeft: '4px solid #10b981',
            borderRadius: '8px',
            padding: '10px 14px',
            fontSize: '13px',
            fontWeight: '500',
            boxShadow: '0 8px 20px rgba(0, 0, 0, 0.25)',
            opacity: '0',
            transform: 'translateY(8px)',
            transition: 'opacity 0.2s ease, transform 0.2s ease'
        });

        container.appendChild(toast);

        requestAnimationFrame(() => {
            toast.style.opacity = '1';
            toast.style.transform = 'translateY(0)';
        });

        // 最多保留最近 6 条提示，避免堆满屏幕
        while (container.children.length > 6) {
            container.removeChild(container.firstChild);
        }

        setTimeout(() => {
            toast.style.opacity = '0';
            toast.style.transform = 'translateY(8px)';
            setTimeout(() => {
                toast.remove();
            }, 220);
        }, TOAST_DURATION_MS);
    }

    /**
     * 提取单条规则名称（如 AI.list、AI.yaml、direct.txt）
     */
    function extractRuleName(card) {
        const text = card.textContent || '';
        const urlMatch = text.match(/\/ruleset\/([^\s?#]+)/);
        if (urlMatch && urlMatch[1]) {
            return decodeURIComponent(urlMatch[1].trim());
        }
        const fileMatch = text.match(/\b([A-Za-z0-9._-]+\.(?:list|yaml|yml|txt|conf|mrs))\b/i);
        return fileMatch && fileMatch[1] ? fileMatch[1].trim() : '';
    }

    /**
     * 在「已抓取」文字后追加规则名称；若处于更新中或刚变为「已抓取」，触发「已更新 <名称>」弹窗
     */
    function processFetchedLabel(card, options = {}) {
        const { triggerToast = false, forceToast = false } = options;
        const ruleName = extractRuleName(card);
        if (!ruleName) return false;

        let foundFetched = false;
        const walker = document.createTreeWalker(card, NodeFilter.SHOW_TEXT);
        let node;

        while ((node = walker.nextNode())) {
            const raw = node.nodeValue || '';
            const trimmed = raw.trim();
            if (!trimmed.startsWith('已抓取')) continue;

            foundFetched = true;
            const suffix = ` · ${ruleName}`;

            if (!trimmed.includes(suffix)) {
                if (/\s+$/.test(raw)) {
                    node.nodeValue = raw.replace(/\s+$/, '') + suffix + ' ';
                } else {
                    node.nodeValue = raw + suffix;
                }
            }
        }

        if (foundFetched && (triggerToast || forceToast)) {
            const toastKey = `${ruleName}-${card.dataset.mmwUpdateSeq || 'init'}`;
            if (forceToast || !notifiedRules.has(toastKey)) {
                notifiedRules.add(toastKey);
                showUpdatedToast(ruleName);
            }
        }

        return foundFetched;
    }

    /**
     * 向上查找包含单个规则项的最小卡片容器（严格只含 1 条 /ruleset/ 链接）
     */
    function findRuleCard(startEl) {
        let curr = startEl;
        while (curr && curr !== document.body) {
            const buttons = curr.querySelectorAll('button');
            const matches = Array.from(curr.querySelectorAll('a[href*="/ruleset/"], code, span, div, p'))
                .map((node) => ((node.textContent || '').trim().match(/\/ruleset\/[^\s?#]+/) || [])[0])
                .filter(Boolean);

            const uniqueRules = new Set(matches);
            if (buttons.length >= 2 && uniqueRules.size === 1) {
                return curr;
            }
            curr = curr.parentElement;
        }
        return null;
    }

    /**
     * 收集去重后的所有规则卡片及刷新按钮
     */
    function collectRuleItems() {
        const seenCards = new Set();
        const items = [];

        const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
        let node;
        while ((node = walker.nextNode())) {
            const val = (node.nodeValue || '').trim();
            if (!val.includes('/ruleset/') || !/\/ruleset\/[^\s?#]+/.test(val)) continue;

            const card = findRuleCard(node.parentElement);
            if (!card || seenCards.has(card)) continue;
            seenCards.add(card);

            const buttons = Array.from(card.querySelectorAll('button'));
            if (buttons.length === 0) continue;

            // 规则行右侧操作区通常为 [复制, 刷新, 编辑, 删除]，刷新为第 2 个（索引 1）
            const iconBtn = buttons.find((b) => {
                const html = b.innerHTML.toLowerCase();
                const label = ((b.getAttribute('aria-label') || '') + ' ' + (b.title || '')).toLowerCase();
                return (
                    html.includes('refresh') ||
                    html.includes('rotate') ||
                    html.includes('sync') ||
                    html.includes('reload') ||
                    label.includes('刷新') ||
                    label.includes('更新')
                );
            });

            const refreshBtn = iconBtn || (buttons.length >= 4 ? buttons[1] : buttons[0]);

            items.push({
                card,
                refreshBtn,
                name: extractRuleName(card)
            });
        }

        return items;
    }

    /**
     * 同步页面上所有「已抓取」标签的名称
     */
    function syncAllFetchedNames() {
        const items = collectRuleItems();
        items.forEach(({ card }) => {
            processFetchedLabel(card, { triggerToast: isUpdating });
        });
    }

    /**
     * 4 路并发执行更新队列
     */
    async function runConcurrentQueue(items, onProgress) {
        let nextIndex = 0;
        let completed = 0;

        async function worker(workerId) {
            if (workerId > 0) {
                await sleep(workerId * TASK_STAGGER_MS);
            }

            while (!shouldStop) {
                const currentIdx = nextIndex++;
                if (currentIdx >= items.length) break;

                const item = items[currentIdx];
                const seq = (Number(item.card.dataset.mmwUpdateSeq || 0) + 1);
                item.card.dataset.mmwUpdateSeq = String(seq);

                if (item.refreshBtn) {
                    item.refreshBtn.click();
                }

                // 短暂等待 DOM 状态变化，同步「已抓取」名称并弹出「已更新 <名称>」
                await sleep(300);
                processFetchedLabel(item.card, { triggerToast: true, forceToast: true });

                completed++;
                onProgress(completed, items.length, item.name);
            }
        }

        const workerCount = Math.min(CONCURRENCY, items.length);
        const workers = Array.from({ length: workerCount }, (_, idx) => worker(idx));
        await Promise.all(workers);
    }

    async function handleUpdateAll(btn) {
        if (isUpdating) {
            shouldStop = true;
            btn.textContent = '正在停止...';
            return;
        }

        const items = collectRuleItems();
        if (items.length === 0) {
            alert('未找到可更新的规则集，请确认页面已加载完成！');
            return;
        }

        isUpdating = true;
        shouldStop = false;
        const originalText = '更新全部规则';

        btn.style.backgroundColor = '#f59e0b';
        btn.style.borderColor = '#f59e0b';
        btn.style.color = '#ffffff';
        btn.textContent = `4路并发中 (0/${items.length}) [停止]`;

        await runConcurrentQueue(items, (done, total, lastName) => {
            if (!shouldStop) {
                const suffix = lastName ? ` · ${lastName}` : '';
                btn.textContent = `4路并发 (${done}/${total})${suffix} [停止]`;
            }
        });

        syncAllFetchedNames();

        isUpdating = false;
        shouldStop = false;
        btn.textContent = `完成 (${items.length}条) ✓`;
        btn.style.backgroundColor = '#10b981';
        btn.style.borderColor = '#10b981';

        setTimeout(() => {
            btn.textContent = originalText;
            btn.style.backgroundColor = '';
            btn.style.borderColor = '';
            btn.style.color = '';
        }, 2500);
    }

    function injectButton() {
        if (document.getElementById('mmw-update-all-rules-btn')) return;

        const buttons = Array.from(document.querySelectorAll('button'));
        const checkBtn = buttons.find((b) => b.textContent.trim() === '检测可用性');

        if (!checkBtn || !checkBtn.parentElement) return;

        const updateAllBtn = document.createElement('button');
        updateAllBtn.id = 'mmw-update-all-rules-btn';
        updateAllBtn.type = 'button';
        updateAllBtn.className = checkBtn.className;
        updateAllBtn.textContent = '更新全部规则';
        updateAllBtn.style.marginLeft = '8px';
        updateAllBtn.style.cursor = 'pointer';
        updateAllBtn.title = '4路并发刷新全部规则集，并在右下角弹出「已更新 <名称>」';

        updateAllBtn.addEventListener('click', () => handleUpdateAll(updateAllBtn));
        checkBtn.insertAdjacentElement('afterend', updateAllBtn);
    }

    const observer = new MutationObserver(() => {
        if (location.pathname.includes('/rule-providers')) {
            injectButton();
            syncAllFetchedNames();
        }
    });

    observer.observe(document.body, {
        childList: true,
        subtree: true
    });

    injectButton();
    syncAllFetchedNames();
})();

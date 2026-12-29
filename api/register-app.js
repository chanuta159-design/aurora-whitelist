export default async function handler(request, response) {
    if (request.method !== 'POST') {
        return response.status(405).json({ error: 'Method not allowed' });
    }

    const GITHUB_TOKEN = process.env.GITHUB_TOKEN || process.env.GITHUB_PAT;
    const GITHUB_USER = 'chanuta159-design';
    const GITHUB_REPO = 'aurora-whitelist';

    if (!GITHUB_TOKEN) {
        return response.status(500).json({ error: 'Missing GITHUB_TOKEN in environment variables' });
    }

    const body = request.body || {};
    const { repo, version, apkUrl, apkSize, iconUrl, manifest } = body;

    if (!manifest || !manifest.packageName || !apkUrl) {
        return response.status(400).json({ error: 'Missing required app information (packageName, apkUrl, manifest)' });
    }

    const pkg = String(manifest.packageName).trim();
    const cleanApkUrl = String(apkUrl).trim();
    if (!pkg || !cleanApkUrl.startsWith('https://')) {
        return response.status(400).json({ error: 'Invalid packageName or apkUrl (HTTPS required)' });
    }

    const appTitle = String(manifest.name || manifest.name_en || pkg).trim();
    const appNameEn = String(manifest.name_en || appTitle).trim();
    const appCategory = String(manifest.category || '').trim();
    const appDesc = String(manifest.description || '').trim();
    const cleanRepo = String(repo || '').trim();
    const cleanIconUrl = iconUrl ? String(iconUrl).trim() : '';
    const cleanVersion = version ? String(version).trim().replace(/^v/, '') : '1.0.0';
    const now = new Date().toISOString();

    const headers = {
        'Authorization': `token ${GITHUB_TOKEN}`,
        'Content-Type': 'application/json',
        'User-Agent': 'AuroraStore-AppRegistrationService'
    };

    const fetchFile = async (filename) => {
        try {
            const res = await fetch(`https://api.github.com/repos/${GITHUB_USER}/${GITHUB_REPO}/contents/${filename}`, { headers });
            if (res.ok) {
                const data = await res.json();
                return {
                    sha: data.sha,
                    content: JSON.parse(Buffer.from(data.content, 'base64').toString('utf8'))
                };
            }
        } catch (_) {}
        return { sha: null, content: null };
    };

    const saveFile = async (filename, content, sha, commitMsg) => {
        const contentBase64 = Buffer.from(JSON.stringify(content, null, 2), 'utf8').toString('base64');
        const res = await fetch(`https://api.github.com/repos/${GITHUB_USER}/${GITHUB_REPO}/contents/${filename}`, {
            method: 'PUT',
            headers,
            body: JSON.stringify({
                message: commitMsg,
                content: contentBase64,
                sha: sha || undefined
            })
        });
        if (!res.ok) {
            const err = await res.json().catch(() => ({}));
            throw new Error(`Failed to save ${filename}: ${err.message || res.status}`);
        }
        return res.json();
    };

    const sourceRecord = {
        packageName: pkg,
        source: 'CUSTOM',
        name: appTitle,
        name_en: appNameEn,
        category: appCategory,
        description: appDesc,
        iconUrl: cleanIconUrl,
        downloadUrl: cleanApkUrl,
        size: Number(apkSize) || 0,
        versionName: cleanVersion,
        repo: cleanRepo,
        lastUpdated: now
    };

    try {
        const sourcesFile = await fetchFile('app-sources.json');
        const appSources = Array.isArray(sourcesFile.content) ? sourcesFile.content : [];
        const existingSource = appSources.find(a => a.packageName === pkg);

        // Protect existing apps from being hijacked by a different repository
        if (existingSource && existingSource.source === 'CUSTOM' && existingSource.repo && cleanRepo && existingSource.repo !== cleanRepo) {
            return response.status(403).json({
                error: 'Package already registered under a different repository'
            });
        }

        // Optional trusted auto-approve only if REGISTER_SECRET is configured and matches
        const configuredSecret = process.env.REGISTER_SECRET || '';
        const providedSecret = String(request.headers['x-register-secret'] || '').trim();
        const isTrusted = Boolean(configuredSecret && providedSecret && providedSecret === configuredSecret);

        if (!isTrusted) {
            // Queue submission in pending-requests.json for manual admin approval in dashboard
            const requestsFile = await fetchFile('pending-requests.json');
            const pendingRequests = Array.isArray(requestsFile.content) ? requestsFile.content : [];
            const existingIdx = pendingRequests.findIndex(r => r.packageName === pkg);

            const pendingEntry = {
                packageName: pkg,
                title: appTitle,
                iconUrl: cleanIconUrl,
                type: 'CUSTOM',
                repo: cleanRepo,
                versionName: cleanVersion,
                apkUrl: cleanApkUrl,
                customApp: sourceRecord,
                requestCount: existingIdx > -1 ? (pendingRequests[existingIdx].requestCount || 1) + 1 : 1,
                firstRequestedAt: existingIdx > -1 ? (pendingRequests[existingIdx].firstRequestedAt || now) : now,
                lastRequestedAt: now
            };

            if (existingIdx > -1) {
                pendingRequests[existingIdx] = { ...pendingRequests[existingIdx], ...pendingEntry };
            } else {
                pendingRequests.push(pendingEntry);
            }

            await saveFile(
                'pending-requests.json',
                pendingRequests,
                requestsFile.sha,
                `Pending custom app approval: ${appTitle} (${pkg})`
            );

            return response.status(202).json({
                success: true,
                status: 'pending_approval',
                message: `App ${appTitle} submitted for admin approval in whitelist dashboard.`,
                app: sourceRecord
            });
        }

        // Trusted path (valid REGISTER_SECRET): publish immediately
        const [whitelistFile, namesFile, iconsFile, catFile, requestsFile] = await Promise.all([
            fetchFile('whitelist.json'),
            fetchFile('app-names.json'),
            fetchFile('app-icons.json'),
            fetchFile('categorized-whitelist.json'),
            fetchFile('pending-requests.json')
        ]);

        const whitelist = Array.isArray(whitelistFile.content) ? whitelistFile.content : [];
        const appNames = Array.isArray(namesFile.content) ? namesFile.content : [];
        const appIcons = iconsFile.content || {};
        const categorized = catFile.content || { "כללי": [] };
        let pendingRequests = Array.isArray(requestsFile.content) ? requestsFile.content : [];

        const existingSourceIdx = appSources.findIndex(a => a.packageName === pkg);
        if (existingSourceIdx > -1) {
            appSources[existingSourceIdx] = {
                ...appSources[existingSourceIdx],
                ...sourceRecord,
                iconUrl: cleanIconUrl || appSources[existingSourceIdx].iconUrl || ''
            };
        } else {
            sourceRecord.addedAt = now;
            appSources.push(sourceRecord);
        }

        const wlIndex = whitelist.indexOf(pkg);
        if (wlIndex === -1) {
            whitelist.push(pkg);
            appNames.push(appTitle);
        } else {
            appNames[wlIndex] = appTitle;
        }

        if (cleanIconUrl) {
            appIcons[pkg] = cleanIconUrl;
        }

        let categoryUpdated = false;
        const allCategorizedPkgs = new Set(Object.values(categorized).flat());
        if (!allCategorizedPkgs.has(pkg) && appCategory && categorized[appCategory]) {
            categorized[appCategory].push(pkg);
            categoryUpdated = true;
        }

        const initialReqCount = pendingRequests.length;
        pendingRequests = pendingRequests.filter(r => r.packageName !== pkg);

        await saveFile('app-sources.json', appSources, sourcesFile.sha, `Update unified app source: ${appTitle} (${pkg})`);
        await saveFile('whitelist.json', whitelist, whitelistFile.sha, `Whitelist custom app: ${pkg}`);
        await saveFile('app-names.json', appNames, namesFile.sha, `Update name for: ${pkg}`);
        if (cleanIconUrl) {
            await saveFile('app-icons.json', appIcons, iconsFile.sha, `Update icon for: ${pkg}`);
        }
        if (categoryUpdated) {
            await saveFile('categorized-whitelist.json', categorized, catFile.sha, `Categorize custom app into ${appCategory}: ${pkg}`);
        }
        if (pendingRequests.length !== initialReqCount) {
            await saveFile('pending-requests.json', pendingRequests, requestsFile.sha, `Resolved pending request for: ${pkg}`);
        }

        return response.status(200).json({
            success: true,
            status: 'approved',
            message: `App ${appTitle} registered in unified sources successfully!`,
            app: sourceRecord
        });
    } catch (error) {
        console.error('Error registering app source:', error);
        return response.status(500).json({ error: error.message });
    }
}

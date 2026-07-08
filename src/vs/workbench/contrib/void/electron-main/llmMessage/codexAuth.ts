/*--------------------------------------------------------------------------------------
 *  Copyright 2025 Glass Devtools, Inc. All rights reserved.
 *  Licensed under the Apache License, Version 2.0. See LICENSE.txt for more information.
 *--------------------------------------------------------------------------------------*/

import { promises as fs } from 'fs';
import * as os from 'os';
import * as path from 'path';

const CODEX_REFRESH_TOKEN_URL = 'https://auth.openai.com/oauth/token';
const CODEX_OAUTH_CLIENT_ID = 'app_EMoamEEZ73f0CkXaXp7hrann';
const CODEX_ACCESS_TOKEN_REFRESH_WINDOW_MS = 5 * 60 * 1000;
const CODEX_TOKEN_REFRESH_INTERVAL_MS = 8 * 24 * 60 * 60 * 1000;

type CodexTokenData = {
	id_token?: string | { raw_jwt?: string };
	access_token?: string;
	refresh_token?: string;
	account_id?: string | null;
}

type CodexAuthJson = {
	auth_mode?: string;
	OPENAI_API_KEY?: string;
	tokens?: CodexTokenData;
	last_refresh?: string | number;
	personal_access_token?: string;
	[key: string]: unknown;
}

type RefreshResponse = {
	id_token?: string;
	access_token?: string;
	refresh_token?: string;
}

export type CodexAuthHeaders = {
	Authorization: string;
	'ChatGPT-Account-ID'?: string;
	'X-OpenAI-Fedramp'?: 'true';
}

const codexHome = () => {
	const envHome = process.env.CODEX_HOME;
	return envHome && envHome.trim() ? envHome : path.join(os.homedir(), '.codex');
};

const authJsonPath = () => path.join(codexHome(), 'auth.json');

const nonEmptyString = (value: unknown): string | undefined => {
	return typeof value === 'string' && value.trim() ? value : undefined;
};

const getTokenIdJwt = (tokens: CodexTokenData): string | undefined => {
	if (typeof tokens.id_token === 'string') return tokens.id_token;
	if (tokens.id_token && typeof tokens.id_token.raw_jwt === 'string') return tokens.id_token.raw_jwt;
	return undefined;
};

const decodeJwtPayload = (jwt: string): Record<string, any> | null => {
	const parts = jwt.split('.');
	if (parts.length < 2 || !parts[1]) return null;
	const padded = parts[1].replace(/-/g, '+').replace(/_/g, '/').padEnd(Math.ceil(parts[1].length / 4) * 4, '=');
	try {
		return JSON.parse(Buffer.from(padded, 'base64').toString('utf8'));
	} catch {
		return null;
	}
};

const jwtExpirationMs = (jwt: string): number | null => {
	const payload = decodeJwtPayload(jwt);
	return typeof payload?.exp === 'number' ? payload.exp * 1000 : null;
};

const chatGptAuthClaims = (idToken: string | undefined): Record<string, any> | undefined => {
	if (!idToken) return undefined;
	const payload = decodeJwtPayload(idToken);
	const claims = payload?.['https://api.openai.com/auth'];
	return claims && typeof claims === 'object' ? claims : undefined;
};

const shouldRefreshTokens = (authJson: CodexAuthJson, tokens: CodexTokenData) => {
	if (!tokens.refresh_token) return false;

	const accessToken = nonEmptyString(tokens.access_token);
	if (accessToken) {
		const expiresAt = jwtExpirationMs(accessToken);
		if (expiresAt !== null) return expiresAt <= Date.now() + CODEX_ACCESS_TOKEN_REFRESH_WINDOW_MS;
	}

	const lastRefresh = authJson.last_refresh;
	const lastRefreshMs = typeof lastRefresh === 'number' ? lastRefresh : typeof lastRefresh === 'string' ? Date.parse(lastRefresh) : NaN;
	return Number.isFinite(lastRefreshMs) && lastRefreshMs < Date.now() - CODEX_TOKEN_REFRESH_INTERVAL_MS;
};

const readCodexAuthJson = async (): Promise<{ authJson: CodexAuthJson; authPath: string }> => {
	const authPath = authJsonPath();
	try {
		const contents = await fs.readFile(authPath, 'utf8');
		return { authJson: JSON.parse(contents), authPath };
	} catch (error: any) {
		if (error?.code === 'ENOENT') {
			throw new Error(`OpenAI Codex credentials were not found at ${authPath}. Run "codex login" and choose "Sign in with ChatGPT". If Codex is configured to use the OS keyring, set cli_auth_credentials_store = "file" in ~/.codex/config.toml and sign in again.`);
		}
		throw error;
	}
};

const refreshCodexTokens = async (authJson: CodexAuthJson, authPath: string): Promise<CodexAuthJson> => {
	const refreshToken = nonEmptyString(authJson.tokens?.refresh_token);
	if (!refreshToken) throw new Error('OpenAI Codex credentials do not include a refresh token. Run "codex login" again and choose "Sign in with ChatGPT".');

	const response = await fetch(process.env.CODEX_REFRESH_TOKEN_URL_OVERRIDE || CODEX_REFRESH_TOKEN_URL, {
		method: 'POST',
		headers: { 'Content-Type': 'application/json' },
		body: JSON.stringify({
			client_id: process.env.CODEX_APP_SERVER_LOGIN_CLIENT_ID || CODEX_OAUTH_CLIENT_ID,
			grant_type: 'refresh_token',
			refresh_token: refreshToken,
		}),
	});

	if (!response.ok) {
		const body = await response.text().catch(() => '');
		throw new Error(`OpenAI Codex token refresh failed (${response.status}). Run "codex login" again. ${body}`);
	}

	const refreshed = await response.json() as RefreshResponse;
	const currentTokens = authJson.tokens ?? {};
	const nextAuthJson: CodexAuthJson = {
		...authJson,
		tokens: {
			...currentTokens,
			id_token: refreshed.id_token ?? currentTokens.id_token,
			access_token: refreshed.access_token ?? currentTokens.access_token,
			refresh_token: refreshed.refresh_token ?? currentTokens.refresh_token,
		},
		last_refresh: new Date().toISOString(),
	};

	await fs.writeFile(authPath, `${JSON.stringify(nextAuthJson, null, 2)}\n`, 'utf8');
	return nextAuthJson;
};

const authHeadersFromTokenData = (tokens: CodexTokenData): CodexAuthHeaders => {
	const accessToken = nonEmptyString(tokens.access_token);
	if (!accessToken) throw new Error('OpenAI Codex credentials do not include an access token. Run "codex login" and choose "Sign in with ChatGPT".');

	const idToken = getTokenIdJwt(tokens);
	const claims = chatGptAuthClaims(idToken);
	const accountId = nonEmptyString(tokens.account_id) ?? nonEmptyString(claims?.chatgpt_account_id);
	const isFedramp = claims?.chatgpt_account_is_fedramp === true;

	return {
		Authorization: `Bearer ${accessToken}`,
		...(accountId ? { 'ChatGPT-Account-ID': accountId } : {}),
		...(isFedramp ? { 'X-OpenAI-Fedramp': 'true' as const } : {}),
	};
};

export const getCodexAuthHeaders = async (): Promise<CodexAuthHeaders> => {
	const envAccessToken = nonEmptyString(process.env.CODEX_ACCESS_TOKEN);
	if (envAccessToken) {
		const claims = chatGptAuthClaims(envAccessToken);
		const accountId = nonEmptyString(claims?.chatgpt_account_id);
		return {
			Authorization: `Bearer ${envAccessToken}`,
			...(accountId ? { 'ChatGPT-Account-ID': accountId } : {}),
			...(claims?.chatgpt_account_is_fedramp === true ? { 'X-OpenAI-Fedramp': 'true' as const } : {}),
		};
	}

	const { authJson, authPath } = await readCodexAuthJson();
	if (!authJson.tokens) {
		if (authJson.OPENAI_API_KEY || authJson.auth_mode === 'api') {
			throw new Error('OpenAI Codex provider requires ChatGPT subscription auth, but Codex is signed in with an API key. Run "codex login" and choose "Sign in with ChatGPT".');
		}
		if (authJson.personal_access_token) {
			throw new Error('This OpenAI Codex provider currently reads ChatGPT OAuth tokens from auth.json. Run "codex login" and choose "Sign in with ChatGPT".');
		}
		throw new Error(`OpenAI Codex ChatGPT tokens were not found in ${authPath}. If Codex uses keyring credentials, set cli_auth_credentials_store = "file" in ~/.codex/config.toml and sign in again.`);
	}

	const refreshedAuthJson = shouldRefreshTokens(authJson, authJson.tokens)
		? await refreshCodexTokens(authJson, authPath)
		: authJson;

	if (!refreshedAuthJson.tokens) throw new Error('OpenAI Codex credentials are missing tokens after refresh.');
	return authHeadersFromTokenData(refreshedAuthJson.tokens);
};

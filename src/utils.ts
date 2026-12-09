import { Constants } from './constants';
import { fetch } from 'undici';
import * as readline from 'readline/promises';
import { stdin as input, stdout as output } from 'process';
import type { ClientQuest } from './client';

export class Utils extends null {
	public static makeHeaders(init: HeadersInit | undefined) {
		let myHeaders = new Headers(init);
		const isAndroidRequest = myHeaders.get('AndroidRequest') === 'true';
		myHeaders.delete('AndroidRequest');
		// Часовой пояс страны прокси (для записи на дубли из других стран)
		const questTimezone = myHeaders.get('QuestTimezone');
		myHeaders.delete('QuestTimezone');
		myHeaders.set(
			'Authorization',
			myHeaders.get('Authorization')!.replace('Bot ', ''),
		);
		myHeaders.append('accept-language', 'en-US');
		myHeaders.append('x-debug-options', 'bugReporterEnabled');
		myHeaders.append('x-discord-locale', 'en-US');
		myHeaders.append('x-discord-timezone', 'Asia/Saigon');
		if (isAndroidRequest) {
			myHeaders = Utils.mergeHeaders(
				myHeaders,
				Utils.makeAndroidHeaders(true),
			);
		} else {
			myHeaders = Utils.mergeHeaders(
				myHeaders,
				Utils.makeDesktopHeaders(true, true),
			);
		}
		if (questTimezone) myHeaders.set('x-discord-timezone', questTimezone);
		return myHeaders;
	}
	public static makeDesktopHeaders(
		withDiscordClientProperties = true,
		withOriginAndReferer = true,
	) {
		const myHeaders = new Headers();
		myHeaders.append('accept-language', 'vi');
		myHeaders.append('User-Agent', Constants.USER_AGENT);
		if (withOriginAndReferer) {
			myHeaders.append('origin', 'https://discord.com');
			myHeaders.append('referer', 'https://discord.com/channels/@me');
		}
		myHeaders.append('pragma', 'no-cache');
		myHeaders.append('priority', 'u=1, i');
		myHeaders.append(
			'sec-ch-ua',
			'"Not)A;Brand";v="8", "Chromium";v="138"',
		);
		myHeaders.append('sec-ch-ua-mobile', '?0');
		myHeaders.append('sec-ch-ua-platform', '"Windows"');
		myHeaders.append('sec-fetch-dest', 'empty');
		myHeaders.append('sec-fetch-mode', 'cors');
		myHeaders.append('sec-fetch-site', 'same-origin');
		if (withDiscordClientProperties) {
			myHeaders.append(
				'x-super-properties',
				Buffer.from(JSON.stringify(Constants.Properties)).toString(
					'base64',
				),
			);
		}
		return myHeaders;
	}
	public static makeAndroidHeaders(withDiscordClientProperties = true) {
		const myHeaders = new Headers();
		myHeaders.append('accept-language', 'vi');
		myHeaders.append('User-Agent', Constants.ANDROID_USER_AGENT);
		if (withDiscordClientProperties) {
			myHeaders.append(
				'x-super-properties',
				Buffer.from(
					JSON.stringify(Constants.ANDROID_Properties),
				).toString('base64'),
			);
		}
		return myHeaders;
	}
	public static mergeHeaders(a: Headers, b: Headers) {
		const result = new Headers(a);
		b.forEach((value, key) => {
			result.set(key, value);
		});
		return result;
	}
	public static async getProxyTicket(
		applicationId: string,
		client: ClientQuest,
	): Promise<string> {
		// https://discord.com/api/v9/applications/1495767543946809424/proxy-tickets
		const ticket = (await client.rest.post(
			`/applications/${applicationId}/proxy-tickets`,
			{
				body: {},
			},
		)) as {
			ticket: string;
			expires_at: string;
			application_id: string;
			user_id: string;
		};
		return ticket.ticket;
	}
	public static async getActivityReferrer(
		applicationId: string,
		client: ClientQuest,
	): Promise<string> {
		const proxyTicket = await Utils.getProxyTicket(applicationId, client);
		const referrer = new URL(`https://${applicationId}.discordsays.com/`);

		referrer.searchParams.set('instance_id', 'example-cl-instance');
		referrer.searchParams.set('platform', 'desktop');
		referrer.searchParams.set('discord_proxy_ticket', proxyTicket);

		return referrer.toString();
	}
	public static getActivityHeaders(
		questId: string,
		authToken: string = '',
		activityReferrer?: string,
	): Record<string, string> {
		const headers: Record<string, string> = {
			'Content-Type': 'application/json',
			'X-Auth-Token': authToken,
			'X-Discord-Quest-ID': questId,
		};
		if (activityReferrer) {
			headers.Referer = activityReferrer;
		}
		return headers;
	}

	public static async authorizeDiscordSays(
		applicationId: string,
		questId: string,
		authCode: string,
		client: ClientQuest,
	): Promise<{
		token: string | false;
		error: any;
		activityReferrer: string;
	}> {
		let error = null;
		const headers = Utils.makeDesktopHeaders(false, false);
		const activityReferrer = await Utils.getActivityReferrer(
			applicationId,
			client,
		);
		const discordSaysHeaders = Utils.getActivityHeaders(
			questId,
			'',
			activityReferrer,
		);
		for (const [key, value] of Object.entries(discordSaysHeaders)) {
			headers.append(key, value);
		}
		headers.set('X-Discord-Activity-Id', applicationId);
		headers.set('X-Discord-Hostname', `${applicationId}.discordsays.com`);
		try {
			const res = await fetch(
				`https://${applicationId}.discordsays.com/.proxy/acf/authorize`,
				{
					body: JSON.stringify({ code: authCode, activityId: applicationId }),
					method: 'POST',
					headers,
				},
			);
			if (!res.ok) {
				const body = await res.text().catch(() => '');
				return {
					token: false,
					error: `HTTP ${res.status}: ${body || 'Empty response'}`,
					activityReferrer,
				};
			}
			const data = (await res.json().catch(() => ({}))) as any;
			const token = data.token || data.access_token || false;
			return {
				token,
				error: token ? null : 'No token received from ACF authorize',
				activityReferrer,
			};
		} catch (e: any) {
			console.error('Error authorizing with Discord Says:', e);
			return {
				token: false,
				error: e instanceof Error ? e.message : String(e),
				activityReferrer,
			};
		}
	}
	public static async progressDiscordSays(
		applicationId: string,
		questId: string,
		token: string,
		questTarget: number,
		activityReferrer: string,
	): Promise<{ success: boolean; error: any }> {
		const headers = Utils.makeDesktopHeaders(false, false);
		const discordSaysHeaders = Utils.getActivityHeaders(
			questId,
			token,
			activityReferrer,
		);
		for (const [key, value] of Object.entries(discordSaysHeaders)) {
			headers.append(key, value);
		}
		headers.set('X-Discord-Activity-Id', applicationId);
		headers.set('X-Discord-Hostname', `${applicationId}.discordsays.com`);
		try {
			const res = await fetch(
				`https://${applicationId}.discordsays.com/.proxy/acf/quest/progress`,
				{
					headers,
					body: JSON.stringify({
						progress: questTarget,
						quest_id: questId,
					}),
					method: 'POST',
				},
			);
			if (!res.ok) {
				const body = await res.text().catch(() => '');
				return {
					success: false,
					error: `HTTP ${res.status} (${res.statusText || 'Error'}): ${body || 'Empty response'}`,
				};
			}
			return { success: true, error: null };
		} catch (e: any) {
			return {
				success: false,
				error: e instanceof Error ? e.message : String(e),
			};
		}
	}
	public static async askQuestion(promptText: string): Promise<string> {
		const rl = readline.createInterface({ input, output });
		try {
			const answer = await rl.question(promptText);
			return answer;
		} finally {
			rl.close();
		}
	}
	public static async updateLatestBuildVersion(): Promise<void> {
		try {
			console.info(
				'Fetching latest Discord build number (Desktop Version)...',
			);
			const response = await fetch('https://discord.com/app', {
				headers: { 'User-Agent': Constants.USER_AGENT },
			});
			if (!response.ok) {
				console.warn(
					`Failed to fetch Discord page (${response.status})`,
				);
				return;
			}
			const html = await response.text();
			// Find JS asset files
			let scripts = Array.from(
				html.match(/\/assets\/web.([a-f0-9]+)\.js/g) || [],
			);
			if (!scripts || scripts.length === 0) {
				console.warn('No JS assets found in HTML.');
				return;
			}

			for (const scriptPath of scripts) {
				try {
					const assetUrl = `https://discord.com${scriptPath}`;

					const assetResponse = await fetch(assetUrl, {
						headers: { 'User-Agent': Constants.USER_AGENT },
					});
					if (!assetResponse.ok) continue;
					const jsContent = await assetResponse.text();
					const match = jsContent.match(
						/buildNumber["\s:]+["\s]*(\d{5,7})/,
					);
					if (match) {
						const buildNumber = parseInt(match[1], 10);
						console.log(`Build number: ${buildNumber}`);
						Constants.Properties.client_build_number = buildNumber;
						return;
					}
				} catch {
					continue;
				}
			}
			console.warn('Build number not found in any JS assets.');
			return;
		} catch (error) {
			const errorMessage =
				error instanceof Error ? error.message : String(error);
			console.error('Error fetching latest build number:', errorMessage);
			return;
		}
	}
	public static async extractWebhookInfo(): Promise<{
		id: string;
		token: string;
	} | null> {
		const webhookUrl = process.env.WEBHOOK_URL;
		if (!webhookUrl) {
			console.warn('WEBHOOK_URL not set in environment variables.');
			return null;
		}
		// Check valid
		const req = await fetch(webhookUrl);
		if (!req.ok) {
			console.warn(`Failed to fetch webhook URL (${req.status})`);
			return null;
		}
		const parts = webhookUrl.split('/');
		const webhookPathIndex = parts.findIndex((part) => part === 'webhooks');
		if (webhookPathIndex === -1 || parts.length < webhookPathIndex + 3) {
			console.warn('Invalid webhook URL format.');
			return null;
		}
		const id = parts[webhookPathIndex + 1];
		const token = parts[webhookPathIndex + 2];
		return { id, token };
	}
}

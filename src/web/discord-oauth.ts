import type { SessionUser } from "./auth.ts";

const API = "https://discord.com/api/v10";
const AUTHORIZE_URL = "https://discord.com/oauth2/authorize";
const SCOPES = "identify guilds.members.read";

export class OAuthError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export interface SignIn {
  authorizeUrl(state: string): string;
  signIn(code: string): Promise<SessionUser>;
}

export interface DiscordOAuthConfig {
  readonly clientId: string;
  readonly clientSecret: string;
  readonly redirectUri: string;
  readonly guildId: string;
}

interface DiscordUser {
  id: string;
  username: string;
  global_name?: string | null;
  avatar?: string | null;
}

interface DiscordMember {
  nick?: string | null;
}

export class DiscordOAuth implements SignIn {
  readonly #config: DiscordOAuthConfig;
  readonly #fetch: typeof fetch;

  constructor(config: DiscordOAuthConfig, fetchImpl: typeof fetch = fetch) {
    this.#config = config;
    this.#fetch = fetchImpl;
  }

  authorizeUrl(state: string): string {
    const params = new URLSearchParams({
      response_type: "code",
      client_id: this.#config.clientId,
      scope: SCOPES,
      redirect_uri: this.#config.redirectUri,
      state,
      prompt: "none",
    });
    return `${AUTHORIZE_URL}?${params.toString()}`;
  }

  async signIn(code: string): Promise<SessionUser> {
    const token = await this.#exchange(code);
    const user = (await this.#get("/users/@me", token)) as DiscordUser;
    const member = await this.#get(`/users/@me/guilds/${this.#config.guildId}/member`, token).catch(
      (error: unknown) => {
        if (error instanceof OAuthError && error.status === 404) {
          throw new OAuthError(403, "only members of the Discord server can sign in");
        }
        throw error;
      },
    );
    const nick = (member as DiscordMember).nick;
    return {
      id: user.id,
      username: nick ?? user.global_name ?? user.username,
      avatarUrl:
        user.avatar === undefined || user.avatar === null
          ? undefined
          : `https://cdn.discordapp.com/avatars/${user.id}/${user.avatar}.png?size=64`,
    };
  }

  async #exchange(code: string): Promise<string> {
    const basic = Buffer.from(`${this.#config.clientId}:${this.#config.clientSecret}`).toString(
      "base64",
    );
    const response = await this.#request(`${API}/oauth2/token`, {
      method: "POST",
      headers: {
        authorization: `Basic ${basic}`,
        "content-type": "application/x-www-form-urlencoded",
      },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code,
        redirect_uri: this.#config.redirectUri,
      }).toString(),
    });
    const body = (await response.json().catch(() => ({}))) as { access_token?: unknown };
    if (!response.ok || typeof body.access_token !== "string") {
      throw new OAuthError(401, "Discord did not accept the sign-in, try again");
    }
    return body.access_token;
  }

  async #get(path: string, token: string): Promise<unknown> {
    const response = await this.#request(`${API}${path}`, {
      headers: { authorization: `Bearer ${token}` },
    });
    if (!response.ok) {
      throw new OAuthError(response.status === 404 ? 404 : 502, "Discord refused the request");
    }
    return response.json();
  }

  async #request(url: string, init: RequestInit): Promise<Response> {
    try {
      return await this.#fetch(url, { ...init, signal: AbortSignal.timeout(10_000) });
    } catch {
      throw new OAuthError(503, "Discord is not reachable right now");
    }
  }
}

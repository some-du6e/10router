"use server";

import { NextResponse } from "next/server";
import { exec } from "child_process";
import { promisify } from "util";
import fs from "fs/promises";
import { constants as fsConstants } from "fs";
import path from "path";
import os from "os";
import { getApiKeys } from "@/lib/localDb";
import {
  InvalidAntigravityAdminSettingsError,
  applyAntigravityAdminSettings,
  getAntigravityAdminSettingsPath,
  getAntigravityUserSettingsPath,
  isValidWireProtocol,
  normalizeAntigravityGatewayUrl,
  parseAntigravityAdminSettings,
  resetAntigravityAdminSettings,
  type AntigravityWireProtocol,
} from "@/lib/antigravityConfig.js";
import { pickFields } from "@/lib/cliTools/statusFields.js";
import { writePrivateFile } from "@/lib/cliTools/privateFile.js";
import { findUnsafeConfigValue, unsafeConfigValueError } from "@/lib/cliTools/configValue.js";
import { isKeepExistingKey } from "@/lib/cliTools/keepKey.js";
import {
  CHOOSE_A_KEY_ERROR,
  checkNewBaseUrl as rawCheckNewBaseUrl,
  mayKeepStoredKey,
} from "@/lib/cliTools/keepKeyTarget.js";

const checkNewBaseUrl = rawCheckNewBaseUrl as (args: {
  tool: string;
  baseUrl: string;
  storedBaseUrl?: string | null;
  credential?: string;
  fallback?: string | null;
  otherCredentials?: string[];
  where: string;
}) => Promise<{ foreign: boolean; error: string | null }>;

const execAsync = promisify(exec);

const PERMISSION_ERROR_CODES = new Set(["EACCES", "EPERM", "EROFS"]);

async function pathExists(target: string): Promise<boolean> {
  try {
    await fs.access(target);
    return true;
  } catch {
    return false;
  }
}

async function checkAntigravityInstalled(adminPath: string, userSettingsPath: string): Promise<boolean> {
  const isWindows = os.platform() === "win32";
  const cmds = isWindows ? ["where agy", "where antigravity"] : ["which agy", "which antigravity"];
  for (const cmd of cmds) {
    try {
      await execAsync(cmd, { windowsHide: true });
      return true;
    } catch {
      // try next
    }
  }

  const home = os.homedir();
  const candidates = [
    path.join(home, ".local", "bin", isWindows ? "agy.exe" : "agy"),
    path.join(home, ".gemini", "antigravity-cli"),
    userSettingsPath,
    adminPath,
  ];
  for (const candidate of candidates) {
    if (await pathExists(candidate)) return true;
  }
  return false;
}

async function isAdminPathWritable(adminPath: string): Promise<boolean> {
  try {
    if (await pathExists(adminPath)) {
      await fs.access(adminPath, fsConstants.W_OK);
      return true;
    }
    const dir = path.dirname(adminPath);
    if (await pathExists(dir)) {
      await fs.access(dir, fsConstants.W_OK);
      return true;
    }
    const parent = path.dirname(dir);
    await fs.access(parent, fsConstants.W_OK);
    return true;
  } catch {
    return false;
  }
}

async function readFileOrEmpty(filePath: string): Promise<string> {
  try {
    return await fs.readFile(filePath, "utf-8");
  } catch (error: unknown) {
    if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return "";
    throw error;
  }
}

async function readUserModel(userSettingsPath: string): Promise<string | null> {
  try {
    const raw = await readFileOrEmpty(userSettingsPath);
    if (!raw.trim()) return null;
    const parsed = JSON.parse(raw);
    return typeof parsed?.model === "string" && parsed.model.trim() ? parsed.model.trim() : null;
  } catch {
    return null;
  }
}

async function buildKeyStatus(rawApiKey: string | null): Promise<{ set: boolean; ownKeyId: string | null }> {
  if (!rawApiKey) return { set: false, ownKeyId: null };
  try {
    const keys = await getApiKeys();
    const match = (keys || []).find((k: { id?: string; key?: string }) => k?.key === rawApiKey);
    return { set: true, ownKeyId: match?.id || null };
  } catch {
    return { set: true, ownKeyId: null };
  }
}

export async function GET() {
  try {
    const adminPath = getAntigravityAdminSettingsPath();
    const userSettingsPath = getAntigravityUserSettingsPath();
    const installed = await checkAntigravityInstalled(adminPath, userSettingsPath);
    const writable = await isAdminPathWritable(adminPath);

    if (!installed) {
      return NextResponse.json({
        installed: false,
        settings: null,
        keyStatus: { set: false, ownKeyId: null },
        has10Router: false,
        configPath: adminPath,
        userSettingsPath,
        writable,
        platform: process.platform,
        message: "Antigravity CLI (agy) is not installed",
      });
    }

    let adminRaw = "";
    try {
      adminRaw = await readFileOrEmpty(adminPath);
    } catch (error: unknown) {
      if (!PERMISSION_ERROR_CODES.has(String((error as NodeJS.ErrnoException)?.code || ""))) {
        throw error;
      }
    }

    const parsed = parseAntigravityAdminSettings(adminRaw);
    const userModel = await readUserModel(userSettingsPath);
    const keyStatus = await buildKeyStatus(parsed.rawApiKey);

    const safeGateway = parsed.gateway
      ? pickFields(parsed.gateway, ["enabled", "url", "wireProtocol"])
      : null;
    const safeModels = parsed.models
      ? pickFields(parsed.models, ["defaultModelId", "listCount"])
      : null;

    return NextResponse.json({
      installed: true,
      settings: {
        gateway: safeGateway,
        models: safeModels,
        userModel,
      },
      keyStatus,
      has10Router: Boolean(parsed.gateway?.enabled && parsed.gateway?.url),
      configPath: adminPath,
      userSettingsPath,
      writable,
      platform: process.platform,
    });
  } catch (error) {
    console.log("Error checking antigravity settings:", error);
    return NextResponse.json({ error: "Failed to check antigravity settings" }, { status: 500 });
  }
}

export async function POST(request: Request) {
  try {
    const body = await request.json();
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return NextResponse.json({ error: "Request body must be a JSON object" }, { status: 400 });
    }
    if (typeof body.baseUrl !== "string" || !body.baseUrl.trim()) {
      return NextResponse.json({ error: "baseUrl is required" }, { status: 400 });
    }
    if (body.apiKey !== undefined && body.apiKey !== null && typeof body.apiKey !== "string") {
      return NextResponse.json({ error: "apiKey must be a string" }, { status: 400 });
    }
    if (body.model !== undefined && body.model !== null && typeof body.model !== "string") {
      return NextResponse.json({ error: "model must be a string" }, { status: 400 });
    }

    const baseUrl = body.baseUrl.trim();
    const apiKeyInput = typeof body.apiKey === "string" ? body.apiKey.trim() : "";
    const model = typeof body.model === "string" ? body.model.trim() : "";
    const wireProtocolInput = body.wireProtocol === undefined ? "openai" : body.wireProtocol;

    if (!isValidWireProtocol(wireProtocolInput)) {
      return NextResponse.json(
        { error: 'wireProtocol must be "openai" or "genai"' },
        { status: 400 },
      );
    }
    const wireProtocol: AntigravityWireProtocol = wireProtocolInput;

    const keepingExisting = isKeepExistingKey(apiKeyInput);
    const unsafeField = findUnsafeConfigValue({
      baseUrl,
      ...(keepingExisting ? {} : { apiKey: apiKeyInput }),
      model,
    });
    if (unsafeField) {
      return NextResponse.json({ error: unsafeConfigValueError(unsafeField) }, { status: 400 });
    }

    const adminPath = getAntigravityAdminSettingsPath();
    const existingRaw = await readFileOrEmpty(adminPath);
    const existing = parseAntigravityAdminSettings(existingRaw);
    if (existing.parseError) {
      return NextResponse.json(
        { error: `${existing.parseError} (${adminPath}); fix or remove the malformed file before applying settings.` },
        { status: 400 },
      );
    }
    const normalizedUrl = normalizeAntigravityGatewayUrl(baseUrl, wireProtocol);

    if (keepingExisting) {
      if (!existing.rawApiKey || !(await mayKeepStoredKey(normalizedUrl, existing.gateway?.url))) {
        return NextResponse.json({ error: CHOOSE_A_KEY_ERROR }, { status: 400 });
      }
    }

    const effectiveApiKey = keepingExisting ? existing.rawApiKey! : (apiKeyInput || "sk_10router");

    const baseCheck = await checkNewBaseUrl({
      tool: "Antigravity",
      baseUrl: normalizedUrl,
      storedBaseUrl: existing.gateway?.url || null,
      credential: keepingExisting ? "" : apiKeyInput,
      fallback: existing.rawApiKey ? "its stored gateway API key" : null,
      otherCredentials: existing.otherCredentials,
      where: adminPath,
    });
    if (baseCheck.error) {
      return NextResponse.json({ error: baseCheck.error }, { status: 400 });
    }

    const nextJson = applyAntigravityAdminSettings(existingRaw, {
      baseUrl: normalizedUrl,
      apiKey: effectiveApiKey,
      model,
      wireProtocol,
    });

    await fs.mkdir(path.dirname(adminPath), { recursive: true });
    await writePrivateFile(adminPath, nextJson);

    return NextResponse.json({
      success: true,
      message: "Antigravity gateway settings applied successfully!",
      configPath: adminPath,
      wireProtocol,
    });
  } catch (error: unknown) {
    if (error instanceof InvalidAntigravityAdminSettingsError) {
      return NextResponse.json({ error: error.message }, { status: 400 });
    }
    const code = String((error as NodeJS.ErrnoException)?.code || "");
    if (PERMISSION_ERROR_CODES.has(code)) {
      const adminPath = getAntigravityAdminSettingsPath();
      return NextResponse.json(
        {
          error: `Permission denied writing ${adminPath}. Use Manual Config to write it with sudo/Administrator privileges, or export AGY_LLM_GATEWAY_* environment variables.`,
        },
        { status: 403 },
      );
    }
    console.log("Error updating antigravity settings:", error);
    return NextResponse.json({ error: "Failed to update antigravity settings" }, { status: 500 });
  }
}

export async function DELETE() {
  try {
    const adminPath = getAntigravityAdminSettingsPath();
    let existingRaw = "";
    try {
      existingRaw = await fs.readFile(adminPath, "utf-8");
    } catch (error: unknown) {
      if ((error as NodeJS.ErrnoException)?.code === "ENOENT") {
        return NextResponse.json({ success: true, message: "No Antigravity admin settings file to reset" });
      }
      throw error;
    }

    const { content, empty } = resetAntigravityAdminSettings(existingRaw);
    if (empty || content === null) {
      await fs.unlink(adminPath);
    } else {
      await writePrivateFile(adminPath, content);
    }

    return NextResponse.json({
      success: true,
      message: "Antigravity gateway settings reset successfully!",
      configPath: adminPath,
    });
  } catch (error: unknown) {
    if (error instanceof InvalidAntigravityAdminSettingsError) {
      return NextResponse.json({ error: error.message }, { status: 400 });
    }
    const code = String((error as NodeJS.ErrnoException)?.code || "");
    if (PERMISSION_ERROR_CODES.has(code)) {
      const adminPath = getAntigravityAdminSettingsPath();
      return NextResponse.json(
        { error: `Permission denied modifying ${adminPath}. Remove or edit the file with sudo/Administrator privileges.` },
        { status: 403 },
      );
    }
    console.log("Error resetting antigravity settings:", error);
    return NextResponse.json({ error: "Failed to reset antigravity settings" }, { status: 500 });
  }
}

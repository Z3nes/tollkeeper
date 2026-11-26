// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Zekeriye Enes Akçimen

/**
 * Single source of truth for product naming across CLI, dashboard, Windows launcher,
 * configuration filenames, environment variables, and Task Scheduler entries.
 * Changing the product name requires updating only this file (plus package.json).
 */
export const PRODUCT_NAME = 'Tollkeeper';
export const CLI_NAME = 'tollkeeper';
export const CONFIG_FILE_NAME = `${CLI_NAME}.config.json`;
export const CONFIG_EXAMPLE_FILE_NAME = `${CLI_NAME}.config.example.json`;
export const ENV_PREFIX = CLI_NAME.toUpperCase();
export const ENV_LANG = `${ENV_PREFIX}_LANG`;
export const WINDOWS_APP_NAME = PRODUCT_NAME;
export const WINDOWS_APP_EXE = `${PRODUCT_NAME}.exe`;
export const WINDOWS_APP_CONFIG_NAME = `${CLI_NAME}.json`;
export const WINDOWS_APP_RUN_VALUE = PRODUCT_NAME;
export const TASK_SCHEDULER_NAME = `${PRODUCT_NAME}Overnight`;
export const REPO_URL = 'https://github.com/Z3nes/tollkeeper';

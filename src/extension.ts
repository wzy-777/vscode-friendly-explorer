import * as vscode from 'vscode';
import * as utils from './utils';
import * as gallery from './gallery/gallery';
import * as viewer from './viewer/viewer';
import * as telemetry from './telemetry';
import { initI18n } from './i18n';

export function activate(context: vscode.ExtensionContext) {
	initI18n();
	utils.readPackageJSON(context);

	telemetry.activate(context);
	gallery.activate(context);
	viewer.activate(context);
}

export function deactivate() {
	gallery.deactivate();
	viewer.deactivate();
	telemetry.deactivate();
}

(function () {
	const vscode = acquireVsCodeApi();
	const container = document.getElementById('container');
	const image = document.getElementById('image');

	const options = { minZoom: 0.6 };
	let instance = panzoom(container, options);

	// The gallery can retarget this viewer to another image without opening a
	// new tab; rebuild the panzoom instance so the new image starts centered
	// at 100% (panzoom has no public reset in 9.x).
	window.addEventListener('message', event => {
		const message = event.data;
		if (!message || message.command !== 'POST.viewer.setImage') { return; }
		const src = typeof message.src === 'string' ? message.src : '';
		if (!src) { return; }
		instance.dispose();
		container.style.transform = '';
		image.src = src;
		instance = panzoom(container, options);
	});

	// The extension queues retarget messages until this script is listening.
	vscode.postMessage({ command: 'POST.viewer.ready' });
}());

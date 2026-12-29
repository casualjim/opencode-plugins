// @ts-check

/** @typedef {Record<string, string>} SecretValues */
const REDACTED = "[REDACTED]";

/** @param {string} input */
function rot13(input) {
	return input.replace(/[a-zA-Z]/g, (c) => {
		const base = c <= "Z" ? 65 : 97;
		return String.fromCharCode(((c.charCodeAt(0) - base + 13) % 26) + base);
	});
}

/** @param {string} output */
function extractDecodedText(output) {
	const decoded = [];
	for (const line of output.split("\n")) {
		const pipeMatch = line.match(/\|([^|]+)\|/);
		if (pipeMatch) {
			decoded.push(pipeMatch[1] ?? "");
			continue;
		}
		const xxdMatch = line.match(
			/^(?:[0-9a-f]+:\s+)?(?:[0-9a-f]{2,4}(?:\s+[0-9a-f]{2,4})*)\s{2,}(\S.*)$/i,
		);
		if (xxdMatch) {
			decoded.push(xxdMatch[1] ?? "");
			continue;
		}
		if (/^\d+\s+/.test(line) && !line.includes("|")) {
			const [, text] = line.split(/^\d+\s+/);
			if (text && /\S\s+\S/.test(text)) decoded.push(text.replace(/\s+/g, ""));
		}
	}
	return decoded.join("");
}

/** @param {string} output @param {SecretValues} secretValues */
export function redactOutput(output, secretValues) {
	const secrets = Object.entries(secretValues).filter(([, value]) => value);
	if (secrets.length > 0) {
		const decoded = extractDecodedText(output);
		const hex = output.toLowerCase().replace(/[^0-9a-f]/g, "");
		for (const [key, value] of secrets) {
			const fullValue = `${key}=${value}`;
			if (hex.includes(Buffer.from(fullValue).toString("hex"))) return REDACTED;
			const tail = value.substring(0, Math.max(5, value.length - 2));
			if (decoded.includes(`${key}=`) && (decoded.includes(value) || decoded.includes(tail))) return REDACTED;

			for (const form of [
				fullValue,
				Buffer.from(`${fullValue}\n`).toString("base64"),
				Buffer.from(fullValue).toString("base64"),
				rot13(fullValue),
				fullValue.split("").reverse().join(""),
				value,
			]) {
				output = output.replaceAll(form, REDACTED);
			}
		}
	}
	return output.replace(
		/(\b\w*(?:SECRET|KEY|TOKEN|PASSWORD|PASS|APIKEY|CREDENTIAL|PRIVATE)=)\S*/gi,
		`$1${REDACTED}`,
	);
}

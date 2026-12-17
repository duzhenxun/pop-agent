import { Image, StyleSheet, Text, View } from "react-native";

const ENGINE_ICONS = {
	pi: require("../../assets/engines/pi.png"),
	codex: require("../../assets/engines/codex.png"),
	agy: require("../../assets/engines/agy.png"),
	antigravity: require("../../assets/engines/agy.png"),
	dsh: require("../../assets/engines/dsh.png"),
	deepseek: require("../../assets/engines/dsh.png"),
	claude: require("../../assets/engines/claude.png"),
	opencode: require("../../assets/engines/opencode.png"),
	qwen: require("../../assets/engines/qwen.png"),
	kimi: require("../../assets/engines/kimi.png"),
	copilot: require("../../assets/engines/copilot.png"),
	grok: require("../../assets/engines/grok.png"),
	goose: require("../../assets/engines/goose.png"),
	cline: require("../../assets/engines/cline.png"),
	freehand: require("../../assets/engines/freehand.png"),
} as const;

export function EngineLogo({ engine, size = 18 }: { engine?: string | null; size?: number }) {
	const key = (engine ?? "").trim().toLowerCase() as keyof typeof ENGINE_ICONS;
	const src = ENGINE_ICONS[key];
	if (!src) {
		const initial = (key[0] ?? "A").toUpperCase();
		return (
			<View
				style={[
					styles.fallback,
					{ width: size, height: size, borderRadius: Math.round(size * 0.28) },
				]}
			>
				<Text style={[styles.fallbackText, { fontSize: Math.max(10, Math.round(size * 0.6)) }]}>
					{initial}
				</Text>
			</View>
		);
	}
	return <Image source={src} style={{ width: size, height: size, borderRadius: Math.round(size * 0.22) }} resizeMode="contain" />;
}

const styles = StyleSheet.create({
	fallback: {
		backgroundColor: "#64748b22",
		alignItems: "center",
		justifyContent: "center",
	},
	fallbackText: {
		color: "#64748b",
		fontWeight: "700",
	},
});

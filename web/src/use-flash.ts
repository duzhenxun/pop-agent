/**
 * 「刚刚变过」——用来给**别人改的**东西闪一下。
 *
 * 场景：分支名不是用户在这里改的（终端里 `git checkout`、智能体切了分支），
 * 界面自己跟上之后必须**告诉用户一声**，否则他看到的就是「名字突然变了」，
 * 甚至会怀疑自己点错了。
 *
 * 用法：`const flash = useFlash(git.changedAt)`，然后把 `flash` 变成某个 `-flash` 类名，
 * CSS 里写一段 约 6 秒的醒目脉冲动画。`token` 是**时间戳 / 计数**，变大就闪。
 *
 * 首帧不闪：组件刚挂载时 `token` 里带的是历史值（比如上一次会话就变过），
 * 那不是「刚刚发生的事」。
 */
import { useEffect, useRef, useState } from "react";

export function useFlash(token: number, durationMs = 6000): boolean {
	const [on, setOn] = useState(false);
	const last = useRef(token);
	useEffect(() => {
		if (token === last.current) return;
		last.current = token;
		setOn(true);
		const timer = window.setTimeout(() => setOn(false), durationMs);
		return () => window.clearTimeout(timer);
	}, [token, durationMs]);
	return on;
}

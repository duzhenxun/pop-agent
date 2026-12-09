/**
 * 朗读小宠物的两项本机偏好：**开不开**、**选哪只动物**。
 *
 * 判据跟主题、字号一样：这是「这台机器上怎么显示」的东西 —— 手机想要一只猫、桌面不想要，
 * 本来就该各记各的，所以存 `localStorage`，不进服务端快照。
 *
 * 显隐沿用 `ui-prefs.ts` 那套布尔通道（`useStoredBool`，同页事件 + 跨标签页 `storage`）；
 * 动物是个字符串，另开一条同形的事件（那个通道只带布尔，混用会把 🐱 当成 `true`）。
 */
import { useEffect, useState } from "react";
import { readStored, writeStored, writeStoredBool } from "./ui-prefs.ts";

/** 显隐：默认**开**（做了就是为了用的） */
export const PET_ENABLED_KEY = "pop-agent.speech.pet.enabled";
/** 形象：存动物 id（同时兼容旧版存下的 emoji，平滑升级） */
export const PET_ANIMAL_KEY = "pop-agent.speech.pet.animal";

/** 可选的动物（顺序就是设置里的顺序） */
export const PET_ANIMALS = [
	{ id: "cat", emoji: "🐱", zh: "小橘猫", en: "Cat" },
	{ id: "fox", emoji: "🦊", zh: "小狐狸", en: "Fox" },
	{ id: "rabbit", emoji: "🐰", zh: "小白兔", en: "Rabbit" },
	{ id: "penguin", emoji: "🐧", zh: "小企鹅", en: "Penguin" },
	{ id: "shiba", emoji: "🐶", zh: "小柴犬", en: "Shiba" },
	{ id: "panda", emoji: "🐼", zh: "小熊猫", en: "Panda" },
] as const;

export type PetAnimalId = (typeof PET_ANIMALS)[number]["id"];

export const DEFAULT_PET_ANIMAL: PetAnimalId = PET_ANIMALS[0].id;

/**
 * 关掉宠物（右键菜单里的「关闭宠物」）。
 *
 * 走 `ui-prefs` 的布尔通道，所以 `useStoredBool` 的订阅者（宠物自己、设置里那个勾选框）
 * 同一帧就一起更新 —— 不用刷新，也不会出现「关掉了下次又冒出来」。
 * 想再打开：设置 → 语音播报 → 朗读小宠物。
 */
export function writePetEnabled(enabled: boolean): void {
	writeStoredBool(PET_ENABLED_KEY, enabled);
}

const ANIMAL_EVENT = "pop-agent:speech-pet-animal";

/** 把本地存下的值归一化为当前支持的宠物 id（兼容旧版 emoji 字符串） */
export function normalizePetAnimal(raw: string | null | undefined): PetAnimalId {
	if (!raw) return DEFAULT_PET_ANIMAL;
	const hit = PET_ANIMALS.find((item) => item.id === raw || item.emoji === raw);
	return hit ? hit.id : DEFAULT_PET_ANIMAL;
}

/** 读存下来的动物；不认识的值（手改过 / 以后删了某个形象）回默认 */
export function readPetAnimal(): PetAnimalId {
	return normalizePetAnimal(readStored(PET_ANIMAL_KEY));
}

export function writePetAnimal(animal: PetAnimalId | string): void {
	const normalized = normalizePetAnimal(animal);
	writeStored(PET_ANIMAL_KEY, normalized);
	try {
		window.dispatchEvent(new CustomEvent<PetAnimalId>(ANIMAL_EVENT, { detail: normalized }));
	} catch {
		// 没有 window（SSR / 单测）就算了，本页自己已经拿到新值
	}
}

/** 当前动物 + 换一只（同页立刻生效；跨标签页靠 `storage`） */
export function usePetAnimal(): [PetAnimalId, (animal: PetAnimalId) => void] {
	const [animal, setAnimal] = useState<PetAnimalId>(() => readPetAnimal());
	useEffect(() => {
		const onCustom = (event: Event) => setAnimal(normalizePetAnimal((event as CustomEvent<string>).detail));
		const onStorage = (event: StorageEvent) => {
			if (event.key === null || event.key === PET_ANIMAL_KEY) setAnimal(readPetAnimal());
		};
		window.addEventListener(ANIMAL_EVENT, onCustom);
		window.addEventListener("storage", onStorage);
		return () => {
			window.removeEventListener(ANIMAL_EVENT, onCustom);
			window.removeEventListener("storage", onStorage);
		};
	}, []);
	return [animal, writePetAnimal];
}

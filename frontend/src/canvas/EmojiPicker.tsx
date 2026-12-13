import { useState } from 'react';

const categories = {
  常用: '📚 💡 ⭐ 📌 🔎 📝 🎯 🚀 🗂️ ✅ 🔥 ❤️ 🏠 🎨 📅 💬',
  工作: '💼 👩‍💻 👨‍💻 🖥️ 📊 📈 🛠️ 🔧 🧪 🔬 🧠 📐 📎 🗃️ ✉️ 🤝',
  心情: '😀 😊 🥰 🤩 😎 🤔 😴 🥳 😅 😂 🥹 🤯 😍 👋 👍 🙌',
  自然: '🌱 🌿 🌸 🌻 🌳 🍀 🍄 🌈 ☀️ 🌙 🌊 🐱 🐶 🐼 🦊 🦋',
  符号: '🟢 🟡 🔴 🔵 🟣 🟠 ⚪ ⚫ ✔️ ❌ ⚠️ ❓ ❗ ➕ ♻️ 💯',
};
type Category = keyof typeof categories;
export default function EmojiPicker({
  value,
  change,
}: {
  value: string;
  change: (value: string) => void;
}) {
  const [category, setCategory] = useState<Category>('常用');
  const [preview, setPreview] = useState('');
  const choices = categories[category].split(' ');
  return (
    <div className="emoji-picker">
      <div className="emoji-input">
        <label>
          图标
          <input
            placeholder="选择下方 Emoji 或输入文字"
            value={value}
            maxLength={16}
            onChange={(e) => change(e.currentTarget.value)}
          />
        </label>
        <output aria-label="预览">{preview || value.trim()}</output>
        <button
          type="button"
          disabled={!value}
          onClick={() => {
            setPreview('');
            change('');
          }}
        >
          清除
        </button>
      </div>
      <div className="emoji-categories">
        {(Object.keys(categories) as Category[]).map((name) => (
          <button
            key={name}
            type="button"
            aria-pressed={category === name}
            onClick={() => {
              setPreview('');
              setCategory(name);
            }}
          >
            {name}
          </button>
        ))}
      </div>
      <div
        className="emoji-options"
        role="group"
        aria-label={category + ' Emoji'}
        onMouseLeave={() => setPreview('')}
        onBlur={() => setPreview('')}
      >
        {choices.map((emoji, index) => (
          <button
            type="button"
            key={emoji}
            aria-pressed={value === emoji}
            onMouseEnter={() => setPreview(emoji)}
            onFocus={() => setPreview(emoji)}
            onClick={() => change(emoji)}
            onKeyDown={(event) => {
              const delta: Record<string, number> = {
                ArrowLeft: -1,
                ArrowRight: 1,
                ArrowUp: -8,
                ArrowDown: 8,
              };
              const step = delta[event.key];
              if (!step) return;
              event.preventDefault();
              event.stopPropagation();
              event.currentTarget.parentElement?.querySelectorAll('button')[index + step]?.focus();
            }}
          >
            {emoji}
          </button>
        ))}
      </div>
    </div>
  );
}

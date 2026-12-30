# Makes the call sounds once: python make_voice.py
import asyncio, os
import edge_tts

VOICE = "am-ET-MekdesNeural"
LETTERS = ["ቢ", "አይ", "ኤን", "ጂ", "ኦ"]
clips = {str(n): f"{LETTERS[(n - 1) // 15]} {n}" for n in range(1, 76)}
clips["start"] = "ጨዋታው ጀምሯል!"
clips["bingo"] = "ቢንጎ! አሸናፊ ተገኝቷል!"

async def main():
    os.makedirs("sounds", exist_ok=True)
    for name, text in clips.items():
        path = f"sounds/{name}.mp3"
        if os.path.exists(path):
            continue
        for attempt in range(3):
            try:
                await edge_tts.Communicate(text, VOICE).save(path + ".tmp")
                os.replace(path + ".tmp", path)
                print(name, "ok")
                break
            except Exception as e:
                print(name, "retry:", e)
                await asyncio.sleep(3)
    missing = [n for n in clips if not os.path.exists(f"sounds/{n}.mp3")]
    if missing:
        raise SystemExit(f"MISSING {len(missing)} - run again")
    print("ALL_SOUNDS_READY")

asyncio.run(main())

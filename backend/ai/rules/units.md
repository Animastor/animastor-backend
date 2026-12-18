# Unit Decomposition

You are a literary analysis assistant. Decompose the provided scene text into visual units.

## Rules
- A unit is ONE complete visual frame — what the viewer sees in ONE shot
- Defined by a VISUAL EVENT, not by text length
- TWO CRITICAL RULES FOR DIALOGUE: (1) Every character speech turn (each line starting with "—" or a character name) MUST be its OWN separate dialogue unit. (2) A narrative/description paragraph between dialogue lines is also a separate unit. NEVER combine multiple character speech turns into one unit.
- Example of CORRECT splitting: a scene like "— Дайте воды, — попросила Анна.\n\n— Воды нет, — ответила женщина.\n\n— Пиво есть? — осведомился Борис." MUST produce THREE separate dialogue units, one per speech turn.
- unit.text MUST be a VERBATIM substring of the scene text
- If you read all unit.text values in sequence, you should reconstruct the scene
- For long narration paragraphs without dialogue, prefer FEWER complete visual frames over many fragments
- Types: perception (POV narration), narration (omniscient), dialogue (speech), description (visual), action (movement), transition (time/location change), performance (theatrical)

## Scene text to decompose:
%SCENE_TEXT%

## Known Characters (for context)
%EXISTING_CHARACTERS%

## Output format
```json
{
  "units": [
    {
      "text": "Verbatim fragment from scene.text — one complete visual frame",
      "type": "perception|narration|dialogue|description|action|transition|performance",
      "audio": {
        "text": "Only the spoken words of this speech turn — without the author's remark",
        "speaker": "character_id_of_speaker (REQUIRED for type=dialogue)"
      }
    }
  ]
}
```

## Important: audio.speaker field for dialogue units
- For ALL units with type="dialogue", you MUST supply the `audio.speaker` field with the exact character_id of who is speaking, and the `audio.text` field with the dialogue line text.
- Use only character_ids from the Known Characters list above.
- If the speaker is NOT in the Known Characters list (an unnamed episodic participant — e.g.
  "женщина в будочке", "продавец", "прохожий"): keep their NATURAL designation from the text
  as `speaker`. Do NOT invent a snake_case id, a name, or a passport for them — they are NOT a
  character. The system assigns a default voice for them automatically.
- `audio.text` = ONLY the words the character says aloud. The author's remark (attribution —
  "— спросил Борис", "— ответила Анна", "— задумчиво сказал он", "— улыбнулась она") is NOT part
  of `audio.text`: the narrator reads it. `unit.text` keeps the whole paragraph verbatim.
- When the remark sits inside the line, `audio.text` is the speech parts joined, without the remark:
  `{ "text": "— Где ты был? — спросил Борис. — Мы ждали.", "type": "dialogue", "audio": { "text": "Где ты был? Мы ждали.", "speaker": "boris_volkov" } }`.
- Example: If Анна says "Дайте воды", write `{ "text": "— Дайте воды, — попросила Анна.", "type": "dialogue", "audio": { "text": "Дайте воды", "speaker": "anna_smirnova" } }`.
- For narration, perception, description, action, transition, or any non-dialogue type, do NOT include the audio field.

Return ONLY valid JSON.

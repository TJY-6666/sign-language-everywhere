# Sign Language Everywhere | Three-minute pitch outline

**Product idea.** A reader who knows a concept in Bahasa Isyarat Malaysia (BIM) may come across an unfamiliar written word. Our product lets them view a BIM sign alongside the original Malay or English text. The classroom prototype demonstrates keyword lookup. Sentence-level translation is a future goal.

## Slide 1 | Problem & Users (30 seconds)

> Some Deaf Malaysians who primarily use Bahasa Isyarat Malaysia (BIM) may understand a concept more readily in BIM than in written Malay or English. When information is available only in writing, an unfamiliar key word can make the whole message harder to understand.

**Speaker notes.** In interviews about their school years, participant #03 recalled asking an older student for help when a dictionary did not resolve a word’s meaning. Participant #23 recalled teachers explaining unfamiliar vocabulary through signing. These accounts motivate our question. Would seeing a familiar sign help a reader follow the rest of a written message? [Chong, 2014, interview transcripts #03 and #23](https://www.academia.edu/39690792/Attitudes_of_Deaf_Malaysians_toward_Malaysian_Sign_Language_within_Deaf_Education_1954_2000_)

## Slide 2 | Solution & Demo (55 seconds)

| Entry point | What the user does | Demo status |
| --- | --- | --- |
| 0. Text-to-sign page | Type or paste Malay or English text. Select a supported word or phrase to see its BIM sign beside the original. | Local M1 demo via `npm run start:bim`. Three demo motions are pending BIM user review. |
| 1. Meeting captions | Follow a speaker’s captions and see a sign for a supported term. | The classroom prototype accepts microphone input. Direct meeting-platform integration is planned. |
| 2. Highlighted browser text | Highlight a phrase on a webpage, view its sign, then continue reading in place. | Planned interface |
| 3. YouTube captions | Watch a video and see the sign associated with a supported caption. | Existing prototype matches a complete caption against a small sign library. |

**Show one example.** Open the [classroom demo](http://127.0.0.1:4327/classroom.html), choose Bahasa Melayu and say *“Pen itu di atas buku.”* Hold a pen above a book. Then move it underneath and say *“Pen itu di bawah buku.”* Point out the full caption and the specific phrase the avatar signs. Before pitching, check the microphone and Azure F0 connection on the presentation laptop.

## Slide 3 | How It Works / Tech Stack (30 seconds)

**In the prototype.** Azure Speech transcribes microphone input in Malay or English. For written input, the lookup can start directly from the text. The program matches a supported term, such as *di bawah*, and the Three.js avatar plays the corresponding Below motion. The demo library contains Above, Below and One. [Motion sources and licences](../assets/bim/index.json)

**Building the motion library.** A separate Python workflow uses MediaPipe to estimate body, hand and face landmarks from a signed video and map the movement to an avatar. The three demo signs come from existing MySign FBX animations. [Video conversion code](../scripts/bim-video-to-landmarks.py)

**Planned AI work.** First, use the surrounding sentence to choose the intended meaning. For example, *right* has different meanings in *turn right* and *the right answer*. Then, for sentence translation, identify who did what and where, and propose a sign sequence that expresses that meaning using BIM grammar and ordering. BIM users would review the proposed expression for meaning and naturalness.

```mermaid
flowchart TD
    speech["Live speech"] --> transcribe
    subgraph voiceAI["AI · Speech recognition (integrated)"]
        transcribe["Azure Speech transcribes the speaker"]
    end
    transcribe --> text["Malay or English text"]
    written["Typed text, highlighted text or existing captions"] --> text
    text --> meaning
    subgraph languageAI["AI · BIM language processing (planned)"]
        meaning["Identify the intended meaning in context"]
        meaning --> order["Arrange the message using BIM grammar and sign order"]
    end
    order --> lookup["Retrieve matching motions from the BIM sign library"]
    lookup --> display["Display the original text and play the signs on the avatar"]
    style voiceAI fill:transparent,stroke:#718096,stroke-width:2px,stroke-dasharray:6 4
    style languageAI fill:transparent,stroke:#718096,stroke-width:2px,stroke-dasharray:6 4
```

**Reading the diagram.** Dashed boxes mark AI processing. The diagram shows the intended sentence-level workflow. Today's keyword demo goes directly from text to motion lookup and avatar playback.

## Slide 4 | Impact & Validation (40 seconds)

**Technical result.** Simulated Azure recognition events for *di atas* and *di bawah* triggered the expected avatar motions. Live Azure recognition accuracy with a lecturer’s microphone still needs testing.

**User impact to test.** Ask a BIM user to choose a concept they know in BIM but find unfamiliar in written Malay or English. Give them two comparable instructions, one with text alone and one with a keyword sign. Ask them to carry out or explain each instruction. Record what they understood and whether watching the avatar helped or distracted them.

## Slide 5 | Limitations & Next Steps (25 seconds)

**Limitation — sign coverage.** We keep our BIM vocabulary small because each sign needs to convey the intended meaning in context. We currently use two sources: videos from the Malaysian Federation of the Deaf (MFD) as references for sign review, and motion data from MySign for avatar playback.

**Next step — verify before adding.** We plan to review videos and motion data from additional sources. Before adding a sign to the reviewed library, we will check its source and ask BIM users to confirm both its meaning and whether the avatar reproduces it clearly.

**Presenter note.** The three motions shown in the current demo are credited to MySign. Describe MFD videos as review references. The demo’s asset records do not establish MFD approval of the avatar motions. [Demo asset credits](../assets/bim/index.json)

**Scope and event work.** The demo covers three isolated signs. The team connected microphone capture, live-caption handling and keyword-triggered playback to the existing avatar and sign library. Sentence-level BIM grammar and user comprehension still need validation.

**Future interface.** A small box in the **upper-left corner of the avatar** shows a colour and a text label for the word or phrase currently selected.

| Indicator | What it means | What the user sees |
| --- | --- | --- |
| 🟢 Green · Confirmed | The intended meaning is clear and matches a reviewed BIM entry. | The matching sign plays. Confirmation applies to the selected expression. |
| 🟡 Yellow · Uncertain | A candidate exists, but the intended meaning or sign choice is unclear. | The original phrase stays visible. The user can inspect the candidate meanings. |
| 🔴 Red · Unknown | The system has no supported sign for this meaning. | The phrase stays visible with a “No sign available” label. |

**Future admin workflow.** Yellow and red cases enter a review queue with the term and the reason it was flagged. For private meetings, saving the original sentence would require consent. An admin and BIM reviewers can clarify the meaning, correct or add the sign, and test the original example before marking that use as confirmed. We would like to explore a partnership with the **Malaysian Federation of the Deaf (MFD)** for this review work.

**Closing line.** “We can already show a sign when a supported term appears. Our next step is to learn from BIM users which signs help them understand the whole message, and where our choices need correcting.”

**Proposed judging rubric.** Slides 1 and 4 address Local Need & Potential Impact (30%). Slide 2 shows Innovation & Creativity (20%). Slides 2, 4 and 5 demonstrate Prototype Execution (20%). Slide 3 explains AI Integration (20%). Presentation & Pitch (10%) applies across all five slides. [Participant handbook, section 6](https://docs.google.com/document/d/1iKdtKvoFrPp-v3g_BHJo2OUX6JHjNYobfdNjrZmxyeA/edit)

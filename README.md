# Chronorift

Chess across a branching multiverse. Pieces move through files, ranks, turns and timelines. Reach into the past to fork a new timeline, but every timeline you open hands your opponent a fresh king to hunt.

**Play it at <https://i1288.github.io/chronorift/>**

It runs in the browser with no build step and no dependencies. To run it yourself, serve the folder with any static file server:

```bash
python3 -m http.server 8000
```

Then visit <http://localhost:8000>. Opening the file directly (`file://`) works too, but the bot then thinks on the page instead of in a background worker.

## Rules

- **Full boards.** Every board is a standard 8×8 chess board. Pawns step one square (two from their starting rank) and promote to a queen. Castling and en passant work within a timeline.
- **Every move makes a new board.** Old boards stay behind as history.
- **Four axes.** Pieces other than pawns move along file, rank, turn (T) and timeline (L). Rooks move along one axis, bishops along exactly two in equal steps, queens and kings along any mix, knights two along one axis and one along another. One step in T is one full turn back.
- **Fork the past.** Landing on the latest board of a timeline is free. Landing on a past board opens a new timeline and costs one rift charge; your opponent gains one back (Paradox Echo).
- **The present.** The present is the earliest timeline tip. You must move on every board at the present, and may move on any other tip where it is your move.
- **Rift charges.** White starts with 1, Black with 2, and nobody holds more than 2. You also gain one when you lose a knight, bishop, rook or queen.
- **Winning.** Capture an enemy king on a board at the present to win on the spot. A king taken on a timeline that has run ahead of the present wins once the present reaches that board, unless the opponent wins first or pulls the present back by forking the past. Kings in the past can't be taken. If the present reaches turn 40, a king already taken ahead of the present decides the game; otherwise the most material across all tips wins.

## Features

- Play against Rift Bot on five levels (Easy, Normal, Hard, Expert, Master) or a Custom level where you set its look-ahead (1–6 turns), how many plans and replies it weighs, and its time limit. Hard and above weigh their plans on several threads at once (as many as your device reports, minus one, adjustable on the start menu), so they finish thinking sooner; two players on one screen, or watch the bot play itself with a running commentary.
- Play a friend online: create a link, send it, and the game starts when they open it. The browsers connect directly over WebRTC, using the free [PeerJS](https://peerjs.com) server only to find each other. Your opponent sees your moves as you make them, the player who joined can reload and rejoin with the same link as long as the host keeps the game open, either player can resign (it asks once more first, so a stray tap doesn't end the game), and the end-of-game screen offers a rematch with sides swapped. Some strict networks block direct connections.
- Grid, Vertical and 3D stacked views of the multiverse; in 3D you can hide the opponent's past boards. Boards turn so your color is at the bottom.
- Tap any piece, including your opponent's or one in the past, to preview where it can move.
- Moves you haven't sent yet show as dashed draft boards, and any one of them can be taken back.

## Files

- `index.html` — the page: rendering, input and game flow.
- `engine.js` — the rules engine and bot. It also runs as a Web Worker so the bot thinks off the main thread; the searching levels run one worker per thread and split their plans between them.

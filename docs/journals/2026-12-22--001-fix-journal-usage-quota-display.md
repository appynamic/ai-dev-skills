# Fix journal usage quota display under VS Code

<!-- journal:session 32d436b0-5e12-48e2-89d6-1f645a328c31 -->
<!-- journal:auto-title -->

- Plan : —
- Sessions : `32d436b0` 2026-12-22 (windows)

## Session 2026-12-22 · 32d436b0 (windows)

> le calcul de usage intermédiaire à côté de la détection du modèle ne semble pas marcher. Regarde docs\journals\2026-12-21--001-freshdesk-ticket-response-time-analysis.md : entre deux turns j'ai toujours le meme : _⚙ claude-opus-5-6 · medium · fin : 0 % 5h / 50 % hebdo (utilisé)_

_⚙ début : 0 % 5h / 50 % hebdo (utilisé)_

<!-- journal:turn -->

**Claude** · 09:29

Tu as raison, les chiffres étaient faux. C'est corrigé dans les sources, mais **sous VS Code tu n'auras plus de quotas du tout**, seulement `_⚙ claude-opus-5-6 · medium_`. Je n'ai trouvé aucune source locale à jour pour les remplacer.

**Cause**
- Les hooks ne reçoivent pas les quotas. Ils les lisent dans `~/.claude/journal-usage.json`, que seule la status line écrit.
- Ce fichier n'a pas bougé depuis le 21/12 à 11:53 (3 % 5h / 50 % hebdo, session Haiku), malgré tes sessions VS Code depuis. L'extension ne semble donc pas exécuter la status line.
- Le `0 %` ne venait pas d'une mesure : la fenêtre de 5 h enregistrée était expirée, donc le code affichait 0. Le `50 %` était simplement la dernière valeur connue.
- Le modèle et l'effort restent justes en fin de réponse, car ils viennent du transcript.

**Correctif**
- [journal.mjs](plugins/journal/skills/journal/scripts/journal.mjs) : les quotas ne s'affichent que s'ils viennent de la session en cours, ou d'une autre session datant de moins de 10 min.
- [journal-statusline.mjs](plugins/journal/skills/journal/templates/journal-statusline.mjs) : une nouvelle session ne reprend plus d'anciennes valeurs de plus de 10 min.
- J'ai ajouté un test de régression et mis à jour le [README](README.md). Les 89 tests passent.

**Limite** : une session commencée dans le terminal puis reprise dans VS Code peut encore afficher ses anciens chiffres.

**Pour l'activer**
1. Publie une nouvelle version et mets à jour le plugin : tes hooks tournent sur la 1.5.3 en cache.
2. Relance `node install.mjs --statusline` pour mettre à jour la copie dans `~/.claude`.
3. Régénère `.claude/journal-runtime/` (la copie pour Claude Code web), que je n'ai pas touchée.

Je n'ai rien commité, et les lignes déjà écrites dans le journal Freshdesk restent telles quelles.

Pour de vrais quotas sous VS Code, il faudrait sans doute interroger Anthropic avec ton jeton de connexion. Je ne l'ai pas fait : cela ajouterait un appel réseau et l'usage de tes identifiants dans un hook. Dis-moi si tu veux que j'explore cette piste.

_⚙ claude-opus-5-6 · medium · fin : 0 % 5h / 50 % hebdo (utilisé)_

<!-- journal:reply -->

--------------------------------------------

> oui explore cette piste en utilise le model le moins cher de claude par exemple (haiku en low)

_⚙ début : 0 % 5h / 50 % hebdo (utilisé)_

<!-- journal:turn -->

**Claude** · 10:17

Ça marche : tu peux avoir de vrais quotas sous VS Code, via Haiku en effort low. Un essai réel dans un dépôt jetable, avec le hook de prompt, a donné en ~4 s :

`_⚙ medium · début : 34 % 5h / 73 % hebdo (utilisé)_`

Le CLI `claude` gère lui-même la connexion : le hook ne lit jamais ton jeton.

| Méthode | Durée mesurée | Coût | Format |
|---|---|---|---|
| **Haiku low** (retenue) | 4 à 9 s | ~0,0002 $ par appel (prix catalogue) | JSON |
| `/usage` | 28 s | 0 | texte à analyser |

**Fonctionnement (nouvelle option `usageProbe`)**
- L'appel part en arrière-plan, donc ta session n'attend pas. La ligne `⚙` est complétée quelques secondes plus tard.
- Il a lieu après chaque réponse, et après un prompt seulement si les derniers chiffres ont plus de 10 min.
- Rien n'est lancé si la status line de la session fournit déjà les quotas (CLI).
- La limite signalée plus tôt est aussi corrigée : une session du terminal reprise dans VS Code n'affiche plus ses anciens chiffres.
- En cas d'échec, la ligne reste sans quotas et l'erreur va dans `journal-errors.log`.

Les 90 tests passent, dont un nouveau qui couvre les lignes de début et de fin avec une fausse commande. Le README et SKILL.md sont à jour, et rien n'est commité.

**Pour l'activer**
1. Publie une nouvelle version et mets à jour le plugin.
2. L'option est désactivée par défaut, car elle consomme un peu du quota de chaque utilisateur. Pour l'activer dans tous tes projets, ajoute ceci à `~/.claude/settings.json` :
   ```json
   "env": { "CLAUDE_JOURNAL_USAGE_PROBE": "1" }
   ```
   Pour un seul projet, mets `"usageProbe": true` dans son `.claude/journal.config.json`.

Les chiffres sont ceux de tout le compte : si plusieurs sessions tournent en parallèle, l'écart entre début et fin les inclut toutes. De plus, un tour court peut afficher le même pourcentage au début et à la fin, à cause de l'arrondi à 1 %.

_⚙ claude-opus-5-6 · medium · fin : 34 % 5h / 73 % hebdo (utilisé)_

<!-- journal:reply -->

--------------------------------------------

> et cela marche aussi dans claude code web ?

_⚙ début : 34 % 5h / 73 % hebdo (utilisé)_

<!-- journal:turn -->

**Claude** · 10:33

**Pas aujourd'hui, et je ne peux pas te promettre que ça marchera** : je n'ai rien testé sur le web, seulement sur ta machine.

**Ce qui bloque à coup sûr pour l'instant**
- Le web n'utilise pas le plugin, mais la copie commitée dans `.claude/journal-runtime/`, qui ne contient pas encore la sonde. Il faut la régénérer avec `/journal init`, puis la commiter, dans chaque dépôt concerné.
- Ton `~/.claude/settings.json` local ne s'applique pas dans le bac à sable. Mets plutôt `"usageProbe": true` dans le `.claude/journal.config.json` commité. Attention, cela l'active aussi pour toute l'équipe, en local compris.

**Ce que je ne sais pas**
- Si un hook peut lancer `claude -p` dans le bac à sable : il faut que la commande soit disponible et connectée à ton abonnement.
- Si la réponse y contient les quotas, comme en local.

**Un défaut propre au web** : la ligne `fin` est complétée quelques secondes après la réponse. Si Claude a déjà commité, le journal est donc modifié après le commit. Cette modification peut être perdue si le bac à sable s'arrête, ou laisser un fichier non commité.

Si l'appel échoue, le journal continue normalement : la ligne `⚙` reste sans quotas et l'erreur va dans `journal-errors.log`.

Pour trancher, demande ceci à Claude dans une session web :

```bash
echo ok | claude -p --model haiku --effort low --setting-sources= --strict-mcp-config --tools= --no-session-persistence --output-format stream-json --verbose | grep rate_limit_event
```

- **Une ligne avec `unifiedWindows` s'affiche** : la lecture des quotas fonctionne sur le web. Il restera à régler le problème du commit.
- **Rien ou une erreur** : je te conseille de désactiver la sonde sur le web, pour éviter un appel inutile à chaque réponse.

Colle-moi le résultat et j'adapte le code en conséquence. En attendant, je laisserais `usageProbe` désactivé dans les configs commitées et n'utiliserais que la variable d'environnement sur ta machine.

_⚙ claude-opus-5-6 · medium · fin : 34 % 5h / 73 % hebdo (utilisé)_

<!-- journal:reply -->

--------------------------------------------

> j'ai eu une branche sur ai-agents que je viens de merger sur main, il semble que cela fonctionne le usage probe sur claude code web (cloud) : regarde docs\journals\2026-12-22--002-pre-production-erp-checklist-review.md

_⚙ début : 46 % 5h / 75 % hebdo (utilisé)_

<!-- journal:turn -->

**Claude** · 11:14

Oui, **ça fonctionne sur le web**, et mes deux doutes sont levés. Dans la session web `8c3855d0`, les deux lignes ont leurs quotas :

- `_⚙ début : 46 % 5h / 75 % hebdo (utilisé)_`
- `_⚙ claude-haiku-5-5 · low · fin : 46 % 5h / 75 % hebdo (utilisé)_`

Le bac à sable démarre sans fichier de quotas enregistré, donc ces chiffres viennent forcément de la sonde. `claude -p` y est bien disponible, connecté à ton abonnement, et renvoie les quotas.

**Même valeur au début et à la fin** : ce n'est pas l'ancien bug. C'est un seul tour court en Haiku low, sans doute sous le seuil d'arrondi de 1 %. Un tour plus long devrait montrer un écart.

**Le commit** : le problème que je craignais ne s'est pas produit ici. La ligne `fin` complétée est bien dans le commit `48119dc`, fait à 10:09:43 UTC. Mais un seul essai ne l'exclut pas : si Claude commite avant la fin de la sonde (quelques secondes), les quotas de fin peuvent manquer dans le commit, ou laisser le journal modifié. Le texte de la conversation, lui, est déjà écrit à ce moment-là.

Je garderais donc `"usageProbe": true` dans `ai-agents`. Deux conséquences à connaître :
- L'option est commitée, donc elle s'applique à toute l'équipe, en local comme sur le web.
- Tes autres dépôts ont chacun besoin de la copie `.claude/journal-runtime/` à jour et de cette option pour en profiter sur le web.

Si tu vois un jour un journal web sans quotas de fin, je peux faire attendre la sonde avant le commit, sur le web uniquement. Cela ajouterait quelques secondes, donc je ne le ferais pas sans cas réel.

_⚙ claude-opus-5-6 · medium · fin : 46 % 5h / 75 % hebdo (utilisé)_

<!-- journal:reply -->

--------------------------------------------

> pourquoi au  : "_⚙ début : 46 % 5h / 75 % hebdo (utilisé)_" on ne met pas le model utilisé comme à la fin ?

_⚙ début : 48 % 5h / 75 % hebdo (utilisé)_

<!-- journal:turn -->

**Claude** · 11:20

Parce qu'au moment du prompt, **le hook ne connaît pas encore le modèle**. Claude Code ne le lui transmet pas à cet instant, et aucune réponse n'a encore été produite.

- **À la fin**, le journal lit le transcript, où chaque réponse indique le modèle et l'effort réellement utilisés. C'est donc fiable, même si plusieurs modèles ont servi pendant le tour.
- **Au début**, la seule source est la status line, qui enregistre le modèle de la session. Dans le terminal, tu as donc bien `_⚙ claude-opus-5-5 · high · début : …_`. Sous VS Code et sur le web, il n'y en a pas, et la sonde ne lit que les quotas : son propre modèle est toujours Haiku, l'afficher serait trompeur.

J'ai préféré ne rien mettre plutôt que de deviner. Reprendre le modèle du tour précédent, par exemple, serait faux dès que tu en changes entre deux prompts, et impossible au premier.

On peut quand même l'avoir de façon fiable : **compléter la ligne de début à la fin du tour**, avec le premier modèle réellement utilisé et son effort. Tu aurais alors :

```
_⚙ claude-opus-5-6 · medium · début : 46 % 5h / 75 % hebdo (utilisé)_
…
_⚙ claude-opus-5-6 · medium · fin : 47 % 5h / 75 % hebdo (utilisé)_
```

Le modèle n'apparaîtrait au début qu'une fois la réponse terminée, et l'information répéterait le plus souvent celle de la fin. L'intérêt est surtout d'avoir des lignes homogènes, sans appel supplémentaire. C'est un petit changement : tu veux que je le fasse ?

_⚙ claude-opus-5-6 · medium · fin : 48 % 5h / 75 % hebdo (utilisé)_

<!-- journal:reply -->

--------------------------------------------

> oui fais le

_⚙ début : 48 % 5h / 75 % hebdo (utilisé)_

<!-- journal:turn -->

**Claude** · 11:33

C'est fait : sous VS Code et sur le web, la ligne de début reçoit le modèle et l'effort à la fin du tour.

```
_⚙ claude-opus-5-6 · medium · début : 33 % 5h / 72 % hebdo (utilisé)_
```

- **Plusieurs modèles dans le tour** : le début affiche le premier utilisé, la fin les liste tous.
- **Dans le terminal** : si la status line a déjà donné le modèle au moment du prompt, la ligne n'est pas modifiée.
- **Tour interrompu** : la ligne de début est complétée au prompt suivant, à partir du transcript.
- **Sans `usageProbe`** : le début affiche quand même le modèle et l'effort, sans les quotas.

Cela n'ajoute aucun appel à un modèle. Les 91 tests passent, dont un nouveau pour ce cas, mais je n'ai pas encore essayé dans une vraie session VS Code ou web. Le code est dans [journal.mjs](plugins/journal/skills/journal/scripts/journal.mjs) et [journal-lib.mjs](plugins/journal/skills/journal/scripts/journal-lib.mjs), et le [README](README.md) est à jour.

**Pour l'activer**
1. Publie une nouvelle version (la 1.5.4 ne contient pas ce changement), puis mets à jour le plugin.
2. Pour le web, relance `/journal init` dans `ai-agents` et commite `.claude/journal-runtime/`.
3. Fais de même dans `ai-dev-skills` si tu veux la sonde sur le web ici : sa copie ne la contient toujours pas, même en 1.5.4.

Je n'ai rien commité, et les journaux déjà écrits ne changent pas.

_⚙ claude-opus-5-6 · medium · fin : 48 % 5h / 75 % hebdo (utilisé)_

<!-- journal:reply -->

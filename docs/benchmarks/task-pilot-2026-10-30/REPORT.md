# Pilote de correction de code — 30 octobre 2026

## Verdict

Six sessions Codex CLI Sol ont corrigé le même bug métier dans six copies isolées. Les six patchs sont identiques : le seuil de livraison gratuite est désormais évalué sur le sous-total physique **après** remise. Dans chaque copie, les 27 tests visibles passent, les neuf cas de l'oracle externe passent et les fichiers de contrat/tests restent intacts.

Ce pilote valide la boucle de correction et la vérification indépendante. **Il ne démontre aucun gain causal de tokens, de coût ou de forfait lié à Two-Tier.** Le premier lot a subi une erreur de runtime. Le second ne comporte qu'une tâche, des trajectoires d'exploration différentes et des logs naturellement courts (~3,6 Ko lors de l'échec).

## Tâche et protocole

Le module JavaScript calcule le total d'une commande avec articles physiques, cartes cadeaux, remise et frais de livraison. Le contrat public précise que le seuil de 75 € est calculé après remise et exclut les cartes cadeaux. Le code initial le calcule avant remise. Deux tests visibles échouent sur des paniers qui franchissent le seuil après application du coupon. Les 25 autres cas visibles passent au départ ; aucun bruit artificiel n'a été ajouté. L'oracle caché couvre neuf cas, notamment les frontières du seuil, les paniers mixtes et une remise de 100 %. Il vérifie aussi l'intégrité des tests et que seul le module de production a changé.

Chaque bras part du même commit **à l'intérieur de son lot** avec un prompt métier identique, hors commande du renderer. `normal` affiche la sortie spec de Node ; `silent-failures` retire seulement les annonces des tests réussis et conserve intégralement les blocs d'échec ; `two-tier` rend le résumé et les échecs structurés de `sieveCommandOutput`, avec un log récupérable par pages. Les deux derniers sont des **adaptateurs shell expérimentaux**. Ils ne mesurent ni l'enveloppe MCP native, ni `repotwin_run_checks` sur du code édité : cet outil exige un candidat intact. Les agents pouvaient lire le code, exécuter des commandes supplémentaires et demander le log. Les helpers étaient hors des dépôts modifiables et leurs hashes ont été contrôlés. Un seul tour CLI par bras, modèle `gpt-6.1-sol`, effort low, timeout 240 s, aucune relance automatique.

## Lot 1 : runtime contaminé

Ordre fixé : normal → silent-failures → two-tier. Le shell des agents n'a pas repris le PATH Node24 de l'orchestrateur : la première vérification de **chaque** bras s'est arrêtée avec `/usr/local/bin/node: bad option: --test-reporter=spec` (54 octets, exit 9). Les agents ont ensuite choisi Node25 installé localement. Normal et silencieux ont exécuté un test métier en échec, puis un test final réussi. Two-Tier a consulté une page du log de cette erreur de runtime (54 octets), a corrigé depuis le contrat et le code, puis a exécuté uniquement un test final réussi. **L'agent Two-Tier n'a jamais reçu le diagnostic d'échec métier dans ce lot.** Ses chiffres de tokens ne sont donc pas comparables aux deux autres bras pour l'effet du renderer.

| Bras | Commandes outil | Checks (runtime / métier / final) | Get-log | Logs bruts produits | Sorties check rendues* | Entrée totale | Entrée cache | Entrée hors cache | Sortie totale | Raisonnement inclus | Durée | Oracle |
|---|---:|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---|
| Normal | 6 | 1 / 1 / 1 | 0 | 4 982 B | 4 982 B | 106 873 | 86 400 | 20 473 | 722 | 11 | 18,36 s | Réussi |
| Silencieux | 7 | 1 / 1 / 1 | 0 | 5 006 B | 2 751 B | 99 306 | 87 808 | 11 498 | 758 | 11 | 38,69 s | Réussi |
| Two-Tier | 5 | 1 / 0 / 1 | 1 | 1 357 B | 684 B | 66 547 | 57 216 | 9 331 | 627 | 10 | 16,37 s | Réussi |

\* Les sorties rendues du lot 1 sont reconstruites à partir des logs enregistrés et de l'adaptateur inchangé ; les sorties d'outil JSONL complètes n'avaient pas été conservées. Les octets de la page `get-log` ne figurent pas dans cette colonne ; leur consommation est incluse dans l'usage du tour.

## Lot 2 : runtime fixé

Le lot `clean-runtime` réutilise la même fixture et l'oracle. Le chemin absolu du Node 24.22.1 fourni est présent dans les prompts et dans les commandes `get-log`. L'adaptateur refuse une autre version et enregistre le runtime à chaque check. Préflight et six checks agent ont tous utilisé Node24. Le helper et le sieve compilé ont été hachés avant/après. L'oracle a rejeté la baseline avant chaque bras. Ordre inversé : Two-Tier → silent-failures → normal.

| Bras | Commandes outil | Checks (métier / final) | Get-log | Logs bruts produits | Sorties check rendues | Entrée totale | Entrée cache | Entrée hors cache | Sortie totale | Raisonnement inclus | Durée | Oracle |
|---|---:|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---|
| Two-Tier | 4 | 1 / 1 | 0 | 4 934 B | 3 520 B | 69 471 | 62 336 | 7 135 | 509 | 0 | 12,69 s | Réussi |
| Silencieux | 5 | 1 / 1 | 0 | 4 951 B | 2 697 B | 85 075 | 70 528 | 14 547 | 576 | 0 | 28,84 s | Réussi |
| Normal | 4 | 1 / 1 | 0 | 4 931 B | 4 931 B | 65 677 | 56 320 | 9 357 | 551 | 7 | 15,50 s | Réussi |

Les trois diagnostics d'échec métier du lot 2 étaient présents. Le rendu Two-Tier de l'échec faisait 3 126 B pour 3 639 B de log brut ; le rendu silencieux, 2 581 B pour 3 654 B. Two-Tier renvoie ici à la fois un résumé et les mêmes informations structurées, ce qui augmente sa charge utile pour ce petit cas. Aucun agent du lot 2 n'a demandé le log ; la correction a réussi avec les informations reçues et le code consulté. Cela ne prouve pas que le résumé seul suffisait. La différence de tokens de tour ne suit pas l'ordre des tailles rendues : le bras normal a consommé moins de tokens d'entrée que les deux autres. Les commandes de lecture et les trajectoires diffèrent, avec cache non contrôlé.

Sur ce seul lot, entrée + sortie du tour totalisent 66 228 tokens en normal et 69 980 en Two-Tier (+5,7 % observés), alors que les réponses de check rendues totalisent respectivement 4 931 B et 3 520 B (−28,6 %). Le bras silencieux rend 2 697 B (−45,3 % face au normal) mais utilise 85 651 tokens d'entrée + sortie. Le bras normal ne lit pas le fichier des tests, tandis que Two-Tier lit `test/*` et que le bras silencieux fait une commande d'exploration supplémentaire. Le cache d'entrée Two-Tier est aussi plus important en proportion. Ces écarts de parcours et de cache empêchent d'attribuer les différences de tokens au rendu.

## Consommation observée des six sessions du pilote

Ces compteurs couvrent les six sessions expérimentales, pas les échanges de préparation/review avec l’agent principal et Sol. Six sessions CLI ont produit six événements `turn.completed`, 31 commandes outil terminées, 14 checks et une lecture `get-log`. Durée cumulée des sessions : **130,45 s**. Le lot 1 a utilisé 272 726 tokens d'entrée (231 424 en cache) et 2 107 tokens de sortie ; le lot 2, 220 223 tokens d'entrée (189 184 en cache) et 1 636 tokens de sortie. Usage fournisseur total rapporté : **492 949 tokens d'entrée**, dont **420 608 en cache** et **72 341 hors cache** ; **3 743 tokens de sortie**, dont **39 de raisonnement**. `cached_input_tokens` est inclus dans `input_tokens`, et `reasoning_output_tokens` dans `output_tokens` : ces sous-composants ne sont pas additionnés une seconde fois. Aucun prix ni débit de forfait n'a été estimé. Le JSONL CLI donne l'usage total d'un tour, sans isoler chaque requête interne du modèle.

Les tailles « logs bruts produits » mesurent stdout/stderr générés par les checks ; les tailles « sorties rendues » mesurent seulement les réponses du renderer envoyées à l'agent. Elles excluent lectures de fichiers, prompts, enveloppes d'outils CLI et réponses de l'agent. La mesure de tokens du tour inclut ces autres éléments. Un échantillon d'une seule tâche et un ordre fixe par lot ne permettent pas d'isoler l'effet causal du renderer ou du cache.

## Artefacts et reproduction

Les fixtures, helpers, prompts exacts, logs bruts, sorties rendues, patchs, traces filtrées, manifestes et résultats des deux lots sont conservés dans ce dossier et `clean-runtime/`. Les trois patchs de chaque lot sont identiques. Les traces ont été filtrées et expurgées de motifs de secrets ; aucun secret de connexion n'est inclus. Les chemins des dépôts temporaires dans les manifestes documentent l'exécution d'origine, mais les fixtures sauvegardées permettent de revoir les cas hors de `/tmp`. Les sources de l'oracle sont dans chaque `pilot.py` ; elles n'ont pas été présentées aux agents. Les snapshots du sieve compilé accompagnent les helpers pour l'audit.

Pour vérifier la fixture sauvegardée avec Node24, exécuter `node --test` dans `fixture/` ou `clean-runtime/fixture/` : deux échecs sont attendus avant application d'un des patchs sauvegardés. Le script `reconstruct-rendered.mjs` produit les tailles dérivées du lot 1. Les scripts `pilot.py` refusent de répéter un lot déjà exécuté ; aucun nouvel appel modèle n'est requis pour inspecter les artefacts.

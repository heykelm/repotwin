# Review de cc20644 — 30 octobre 2026

Verdict : architecture prometteuse, mais résultats insuffisants pour valider une économie de tokens ou un seuil de rentabilité. Aucun changement de code produit effectué pendant cette review.

## Vérifications

Base locale HEAD cc20644 ; modification préexistante de twotier-benchmark.mjs limitée à une ligne vide finale, conservée. Node 24.22.1. Build serveur réussi. Suite : 97/99 tests passent dans le sandbox ; les deux tests serveur échouent sur listen EPERM puis passent hors sandbox. Donc 99 tests validés sur les deux exécutions.

Le benchmark original est rejoué via une copie identique dont seul le dossier de sortie change, pour conserver les mesures historiques. Il termine sans erreur ; cela ne signifie pas que tous les diagnostics survivent à la limite de capture.

## Constats prioritaires

1. **P1 — Le log à la demande ne conserve pas la fin des sorties longues.** get_log relit result.output, tronqué aux premiers 64 Kio par command-runner. Dans large-logs, LARGE_ACTUAL et LARGE_EXPECTED sont absents du résumé et du résultat get_log complet. Le résumé ne contient que NOISE_0697 à NOISE_0711. outputTruncated est correctement signalé, mais les descriptions promettant des logs complets sont inexactes. Stocker le flux brut dans un artefact paginable avec une politique de rétention explicite permettrait la récupération ; augmenter seulement la taille du contexte ne résout pas le problème architectural.

2. **P1 — La validation du principal gain est vide.** large-logs utilise expected: [], donc every(...) renvoie true sans vérifier un seul diagnostic. Les autres échecs de sentinelles ne font pas échouer le script. Le −96,6 % mesure une réduction de payload sans démonstration de préservation du diagnostic. Ajouter des assertions non vides sur les valeurs attendue/reçue et vérifier leur récupération à la demande.

3. **P2 — Le parseur node:test compte des échecs fictifs et dégrade le résumé.** Une seule assertion devient trois échecs : première annonce du test, titre « failing tests: », répétition détaillée. Sur assertion, le résumé perd 401 car le diff initial est remplacé par les métadonnées expected/operator/diff. La valeur 401 reste dans extractedFailures.received : ce cas ne constitue donc pas une perte de toute la réponse JSON. Il contredit cependant la conservation annoncée dans le résumé et augmente fortement sa taille. Dédupliquer les annonces et protéger le diff capturé ; tester séparément résumé et objets structurés.

4. **P1 — Le rapport présente des hypothèses comme des mesures.** research-threshold-benchmark.mjs ne lance aucun test ni modèle : enveloppe 450 B, extrait 380 B, taux de fetch 25 %, réponse agent 250 tokens et conversion octets/4 sont fixés. Le tableau « total cumulé facturé » ne mesure aucune facturation. Le script indique même un gain dès son premier point à 200 B, incompatible avec le seuil précis de 600 B annoncé. Les 80/20 % du schéma ne sont pas mesurés. Requalifier le rapport en simulation et retirer les seuils et promesses non démontrés. L’attribution à Astra ne vaut pas validation de ce rapport.

## Mesures reproduites

Tailles UTF-8 du texte JSON MCP, sans enveloppe de transport, sans consommation fournisseur. Raw et lazy sont deux exécutions distinctes (durées et chemins peuvent faire varier quelques octets).

| Cas | Brut B | Lazy B | Variation | Résumé : sentinelles | Get log complet : sentinelles |
|---|---:|---:|---:|---|---|
| assertion | 1809 | 2706 | +49,6 % | Non | Oui |
| multiline | 2090 | 2744 | +31,3 % | Non | Oui |
| multiple-errors | 3939 | 5650 | +43,4 % | Non | Oui |
| large-logs | 67021 | 2273 | −96,6 % | Non | Non |
| typescript-errors | 1080 | 1766 | +63,5 % | Oui | Oui |

La lecture intégrale supplémentaire coûte respectivement 1264, 1553, 3382, 66478 et 528 B. Ce sont des bornes observées pour une lecture complète, pas une stratégie optimale ni une prédiction du comportement agent. Une lecture ciblée peut coûter moins. Pour large-logs, lazy + récupération complète = 68751 B, toujours sans l’erreur perdue.

## Suite utile

Corriger la conservation et la validation avant un nouveau pilote payant. Comparer ensuite des tâches complètes de correction, avec vérification indépendante, baseline terminal habituelle et reporter silencieux, scénarios reconnus/inconnus, diagnostics utiles tôt/tard et plusieurs tailles. Mesurer tous les appels (recherche, lectures, corrections, tests, retries), les tokens réellement rapportés et le cache séparément. Un gain de taille de logs ne donne pas directement un gain de forfait. Aucun nouvel appel IA facturable n’a été lancé pour cette review.

## Reproduction

Avec Node 24 et les dépendances installées :

```sh
node --import tsx scripts/review-twotier-2026-10-30.mjs
node --import tsx scripts/review-context-2026-10-30.mjs
npm run build:server
npm test
```

Voir twotier.txt, context.txt et context-benchmark.json dans ce dossier. Les scripts de review ajoutent des observations ; leurs résultats de préservation doivent être lus explicitement, leur exit code seul ne certifie pas la qualité.

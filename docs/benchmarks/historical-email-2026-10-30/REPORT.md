# Deuxième replay historique — préférence email

Date : 30 octobre 2026.

**Signal favorable sur une deuxième tâche, sans démonstration générale.** Les deux agents ont corrigé le service d'email et passé 12 tests sélectionnés plus trois contrôles indépendants. Le mode assisté a consommé 102 930 tokens d'entrée + sortie contre 118 452 pour le mode habituel, soit **−13,1 % observés sur cette paire**.

## Bug et périmètre

NiceHub Services, correctif historique `297856841ed821ebdf6d0f85eba0f81bca1d1a9e`, parent `7c4e8e069710643c5725c5a4c1bc2b97934f3fcd`. Le service d'envoi continuait à envoyer une notification non critique si la consultation de la préférence email échouait. Le replay couvre seulement la correction de ce service : la route artisan, Flutter et frontend du commit historique ne sont pas évalués.

Chaque copie part des sources backend historiques, 150 fichiers et 2 065 372 octets, avec le test de régression historique. Les bases, fournisseur email et données du test sont simulés ; aucun email réel n'est envoyé. Pas de fichiers d'environnement ni clés copiés. Dépendances locales actuelles via lien, Node24.22.1 fixé ; elles ne sont pas une reconstitution garantie des versions historiques. La préparation a eu lieu dans des copies temporaires sans historique de la solution ni remote, sans modification du projet actif.

La suite sélectionnée comporte `emailNotificationPreference`, `clientEmailTemplates` et `interventionNotificationMessage` : baseline **11/12**, correctif de référence **12/12**, deux corrections agents **12/12**. Oracle Jest indépendant hors contexte agent : panne de préférence avec plusieurs destinataires, filtrage des destinataires mixtes, envoi d'une notification critique sans consultation de préférence. Baseline échoue ; référence et deux corrections passent. L'oracle a été relancé après les sessions par le superviseur.

Ceci n'est ni la suite complète backend ni un test HTTP, mobile ou de production. Tests et configuration restent intacts, les changements portent seulement sur du code source. Aucun commit ou push sur le projet utilisateur.

## Mesures

Une session CLI `gpt-6.1-sol` low par bras, ordre **assisté puis habituel**, inverse de celui du premier replay. Aucun retry.

| Mesure | Habituel | Assisté |
|---|---:|---:|
| Entrée | 117 786 | 102 285 |
| Dont cache | 103 296 | 87 808 |
| Entrée hors cache | 14 490 | 14 477 |
| Sortie | 666 | 645 |
| Entrée + sortie | **118 452** | **102 930** |
| Commandes shell | 5 | 6 |
| Checks via helper | 2 | 2 |
| Lectures get-log | 0 | 0 |
| Octets retournés par helper, contexte inclus | 7 096 | 9 549 |
| Durée | 24,758 s | 24,113 s |
| Tests + oracle | Réussis | Réussis |

Les compteurs d'entrée incluent ceux en cache ; la sortie inclut le raisonnement. Les octets helper ne couvrent pas les autres lectures, instructions et réponses du modèle. L'écart d'entrée hors cache est seulement de **13 tokens** sur cette paire ; aucune équivalence avec prix ou quota d'abonnement ne peut en être déduite.

Le contexte du premier check assisté est automatiquement inclus dans son coût : 206 fichiers et 2 396 872 octets scannés localement en ~181 ms, avec cinq extraits. Le service en cause était classé sixième et absent des extraits. Le test historique était bien présent. Le mode assisté a ensuite lu lui-même le service et effectué une commande shell de plus ; son helper a renvoyé davantage d'octets au total. Les deux agents ont utilisé deux checks complets, aucun test ciblé via le helper et aucune lecture de log à la demande.

Les recherches, la quantité de code affichée, le cache et la trajectoire varient. Un essai par bras ne permet pas d'attribuer le résultat au sélecteur, à la compaction, au nombre d'appels ou au cache. Ce renderer est un adaptateur shell expérimental, pas le MCP produit.

## Rapprochement avec le premier cas

Le replay [badges non lus](../historical-services-2026-10-30/REPORT.md) observait −15,9 % ; celui-ci observe −13,1 %. Les deux corrections sont validées sur leurs périmètres, et les ordres ont été inversés. C'est un motif pour poursuivre les évaluations, pas un pourcentage commercial : deux cas, une session par bras et des tests limités ne suffisent pas à prouver une économie reproductible.

Les deux sessions de ce lot totalisent **220 071 tokens d'entrée**, dont **191 104 en cache**, et **1 311 tokens de sortie**. Ces chiffres excluent préparation, supervision et autres pilotes. Aucune estimation en euros ou durée de forfait.

## Artefacts

`PROTOCOL.md`, `results.json`, `manifest.json`, `source-metadata.json`, `preparation.json`, snapshot `baseline-sanitized.tar.gz`, test de régression et patch historiques, outils `runner.mjs` et `oracle.py`, `runs/` avec prompts, traces, patchs, sorties et validations. Aucun appel modèle supplémentaire n'est nécessaire pour relire ou refaire l'oracle local.

# Comparaison de trois modes : bug historique NiceHub Services

Date : 30 octobre 2026.

## Résultat

**Sur cette exécution, aucun gain de tokens n'a été observé pour le résumé ou le sélecteur.** Les trois modes ont produit une correction acceptée par les mêmes tests sélectionnés et l'oracle indépendant. Le mode habituel a consommé le moins de tokens sur ce cas. Une seule session par mode, des parcours différents et un cache non contrôlé empêchent de conclure à une cause ou de généraliser.

| Mesure | Terminal habituel | Résumé seul | Résumé + sélecteur |
|---|---:|---:|---:|
| Tokens d'entrée | 103 129 | 137 239 | 143 355 |
| Dont cache | 86 144 | 116 480 | 120 192 |
| Entrée hors cache | 16 985 | 20 759 | 23 163 |
| Tokens de sortie | 670 | 670 | 695 |
| **Entrée + sortie** | **103 799** | **137 909** | **144 050** |
| Écart observé face au terminal | référence | +32,9 % | +38,8 % |
| Écart observé face au résumé seul | −24,7 % | référence | +4,5 % |
| Octets des réponses helper | 13 815 | 1 193 | 4 461 |
| Commandes shell | 4 | 5 | 5 |
| Checks | 2 | 2 | 2 |
| Lectures de log à la demande | 0 | 0 | 0 |
| Durée | 21,593 s | 28,025 s | 29,656 s |
| Tests et oracle | Réussis | Réussis | Réussis |

L'entrée en cache est incluse dans l'entrée totale, et les tokens de raisonnement dans la sortie. La taille helper couvre le rendu des checks et le contexte intégré, pas l'ensemble des fichiers lus ni l'enveloppe du modèle. Les tokens de chaque tour couvrent aussi le prompt, les autres commandes et les réponses de l'agent.

Les trois sessions ont totalisé **383 723 tokens d'entrée**, dont **322 816 en cache** et **60 907 hors cache**, et **2 035 tokens de sortie** : **385 758 entrée + sortie**. La préparation du banc, la supervision et les expériences précédentes ne sont pas incluses. Aucun montant facturé ni débit de forfait n'est mesuré.

## Ce qui a été testé

Vrai code historique NiceHub Services, parent du correctif `d323ae98` : les emails destinés aux clients invités pointaient sur une URL d'intervention au lieu de leur lien public. Le replay couvre uniquement le service backend de notification. Les changements de route, schéma, migration et clients du commit historique ne sont pas évalués.

Deux suites hors réseau : baseline **20/21**, référence historique et trois patchs agents **21/21**. Quatre tests indépendants avec doubles vérifient la présence du jeton dans la requête SQL simulée, le lien invité, le repli sans jeton, la priorité d'un lien explicite et l'absence d'email pour une action du client. Les quatre passent pour la référence et les trois corrections ; l'oracle a été relancé par le superviseur après le pilote. Aucun email réel, aucune base de production et aucune modification des projets actifs. Ces validations ne sont ni la suite backend complète, ni un test HTTP ou un contrôle de sécurité du produit.

## Interprétation

Le résumé a réduit les réponses helper à 1 193 octets, mais l'agent a lu davantage de code et effectué une commande shell supplémentaire. Avec le sélecteur, la première réponse inclut trois extraits (test, service et route) et 3 178 octets de contexte JSON ; l'agent a ensuite relu le fichier complet du service et le test, puis exploré des routes. Le terminal a lu des plages plus ciblées et utilisé une commande de moins. Cela explique pourquoi la réduction des sorties de test n'est pas suffisante pour conclure à une baisse des tokens de la tâche ; cela ne prouve pas à elle seule pourquoi les compteurs diffèrent.

Le résumé présentait deux entrées d'échec pour un seul test Jest : le diagnostic contenait les valeurs attendue et reçue, mais le compteur d'échecs est incorrect. Aucun agent n'a demandé le log complet. Le prototype conserve donc encore des limites de parseur.

Le sélecteur avait été ajusté après inspection de ce même bug avant d'être figé pour cette expérience. Ce cas **n'est pas à l'aveugle**. L'ordre était fixé résumé → terminal → sélecteur. Les trois sessions sont de nouvelles exécutions `gpt-6.1-sol` low ; absence de répétitions, cache non contrôlé, contexte initial et comportements différents. Le renderer est un adaptateur shell expérimental, pas le MCP produit. Une analyse causale exigerait plusieurs bugs historiques distincts, répétitions et alternance des ordres, ainsi que la prise en compte des échecs et des lectures supplémentaires.

## Décision

Ne pas annoncer d'économie et ne pas intégrer le sélecteur comme optimisation prouvée. Le résultat du lot précédent sur deux autres bugs (−15,9 % et −13,1 % observés pour l'ancien combo) reste conservé, mais ce troisième cas révèle un résultat opposé. La piste à examiner est de limiter les relectures après présentation d'extraits ; il faut la tester sans empêcher l'agent de lire le contexte indispensable.

## Preuves

`PROTOCOL.md`, `results.json`, `manifest.json`, `baseline-sanitized.tar.gz`, le test et l'oracle indépendants, ainsi que `runs/{summary,normal,guided}/` contenant prompts, traces, rendus, patchs et validations. Les deux suites et l'oracle tournent localement sans nouvel appel modèle. Les scripts refusent d'écraser le lot exécuté.
